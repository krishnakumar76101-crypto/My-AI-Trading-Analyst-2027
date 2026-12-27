const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

app.use(cors());
app.use(express.json());

// Dashboard files
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    backend: "connected",
    version: "2.1"
  });
});

app.get("/api/market", (req, res) => {
  res.json({
    success: true,
    exchanges: ["NSE", "BSE"],
    message: "Live market data not connected yet"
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
    analysis: "AI analysis connection pending",
    trading_mode: "Paper Trading",
    real_orders_enabled: false
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("AI Stock Analyst running on port " + PORT);
});
