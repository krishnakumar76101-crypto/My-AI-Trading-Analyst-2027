import express from "express";

const router = express.Router();

router.get("/status", (req, res) => {
  const angelOneConfigured = Boolean(
    process.env.ANGELONE_API_KEY
  );

  const upstoxConfigured = Boolean(
    process.env.UPSTOX_CLIENT_ID
  );

  res.json({
    success: true,
    brokers: [
      {
        broker: "Angel One",
        configured: angelOneConfigured,
        status: angelOneConfigured
          ? "credentials_configured"
          : "not_configured",
        liveData: false
      },
      {
        broker: "Upstox",
        configured: upstoxConfigured,
        status: upstoxConfigured
          ? "credentials_configured"
          : "not_configured",
        liveData: false
      }
    ]
  });
});

export default router;
