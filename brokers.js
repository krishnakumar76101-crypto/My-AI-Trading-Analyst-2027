import express from "express";

const router = express.Router();

router.get("/status", (req, res) => {
  res.json({
    success: true,
    brokers: [
      {
        broker: "Angel One",
        configured: Boolean(process.env.ANGELONE_API_KEY),
        status: process.env.ANGELONE_API_KEY
          ? "credentials_configured"
          : "not_configured",
        liveData: false
      },
      {
        broker: "Upstox",
        configured: Boolean(process.env.UPSTOX_CLIENT_ID),
        status: process.env.UPSTOX_CLIENT_ID
          ? "credentials_configured"
          : "not_configured",
        liveData: false
      }
    ]
  });
});

export default router;
