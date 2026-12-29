const express = require("express");

const router = express.Router();

function getBrokerStatus(name) {
  const configured =
    name === "angelone"
      ? Boolean(process.env.ANGELONE_API_KEY)
      : Boolean(process.env.UPSTOX_CLIENT_ID);

  return {
    broker: name,
    configured,
    status: configured ? "credentials_configured" : "not_configured",
    liveData: false,
    message: configured
      ? "Credentials present. Authentication is still required."
      : "API credentials not added yet."
  };
}

router.get("/status", (req, res) => {
  res.json({
    success: true,
    brokers: [
      getBrokerStatus("angelone"),
      getBrokerStatus("upstox")
    ]
  });
});

module.exports = router;

