


const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    status: "online",
    name: "AI Stock Trading Analyst 2027",
    message: "AI Trading Backend is running"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    backend: "connected",
    version: "2.0"
  });
});

app.get("/api/market", (req, res) => {
  res.json({
    success: true,
    exchanges: ["NSE", "BSE"],
    message: "Market data integration pending"
  });
});

app.post("/api/analyze", (req, res) => {
  const { symbol } = req.body;

  if (!symbol || typeof symbol !== "string") {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid stock symbol"
    });
  }

  res.json({
    success: true,
    symbol: symbol.trim().toUpperCase(),
    analysis: "AI analysis engine will be connected next.",
    trading_mode: "Analysis only",
    real_orders_enabled: false
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`AI Stock Analyst running on port ${PORT}`);
});
