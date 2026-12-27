
const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    status: "online",
    name: "AI Stock Trading Analyst",
    message: "Backend is running"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    backend: "connected"
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`AI Stock Analyst running on port ${PORT}`);
});
