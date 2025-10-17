const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const axios = require("axios");
const { createClient } = require("@supabase/supabase-js");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Initialize Supabase client with service role key (for admin operations)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Paystack configuration
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;

// Logging middleware
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// Health check endpoint
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    message: "ExpressData Backend Server is running",
    timestamp: new Date().toISOString(),
  });
});

// Verify Paystack transaction
app.post("/api/verify-payment", async (req, res) => {
  try {
    const { reference } = req.body;

    if (!reference) {
      return res.status(400).json({
        success: false,
        message: "Transaction reference is required",
      });
    }

    console.log(`[Verify Payment] Checking reference: ${reference}`);

    // Verify payment with Paystack
    const paystackResponse = await axios.get(
      `https://api.paystack.co/transaction/verify/${reference}`,
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        },
      }
    );

    const paymentData = paystackResponse.data;

    if (!paymentData.status) {
      console.error("[Verify Payment] Paystack API error:", paymentData);
      return res.status(400).json({
        success: false,
        message: "Failed to verify payment with Paystack",
        error: paymentData.message,
      });
    }

    const transaction = paymentData.data;

    console.log("[Verify Payment] Transaction data:", {
      reference: transaction.reference,
      amount: transaction.amount,
      status: transaction.status,
      customer: transaction.customer.email,
    });

    // Check if payment was successful
    if (transaction.status !== "success") {
      return res.status(400).json({
        success: false,
        message: `Payment status is ${transaction.status}`,
        status: transaction.status,
      });
    }

    // Extract metadata
    const metadata = transaction.metadata || {};
    const customFields = metadata.custom_fields || [];

    const getFieldValue = (variableName) => {
      const field = customFields.find((f) => f.variable_name === variableName);
      return field ? field.value : null;
    };

    const offerName = getFieldValue("offer_name");
    const network = getFieldValue("network");
    const recipientPhone = getFieldValue("recipient_phone");
    const buyForSelf = getFieldValue("buy_for_self") === "Yes";
    const userId = getFieldValue("user_id");

    // Check if order already exists
    const { data: existingOrder } = await supabase
      .from("orders")
      .select("id")
      .eq("payment_reference", transaction.reference)
      .single();

    if (existingOrder) {
      console.log(
        "[Verify Payment] Order already exists for reference:",
        transaction.reference
      );
      return res.json({
        success: true,
        message: "Payment already processed",
        order: existingOrder,
      });
    }

    // Create order in Supabase
    const orderData = {
      user_id: userId,
      payment_reference: transaction.reference,
      amount: transaction.amount / 100, // Convert from pesewas to GHS
      currency: transaction.currency,
      status: "pending", // Order status (pending, processing, completed, failed)
      payment_status: "paid",
      offer_name: offerName,
      network: network,
      recipient_phone: recipientPhone,
      buy_for_self: buyForSelf,
      customer_email: transaction.customer.email,
      payment_channel: transaction.channel,
      paid_at: transaction.paid_at,
      created_at: new Date().toISOString(),
    };

    console.log("[Verify Payment] Creating order:", orderData);

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .insert(orderData)
      .select()
      .single();

    if (orderError) {
      console.error("[Verify Payment] Error creating order:", orderError);
      return res.status(500).json({
        success: false,
        message: "Failed to create order",
        error: orderError.message,
      });
    }

    console.log("[Verify Payment] Order created successfully:", order.id);

    // TODO: Trigger fulfillment process (send data/airtime to network provider)
    // This would typically be done via a queue or background job

    res.json({
      success: true,
      message: "Payment verified and order created successfully",
      order: order,
      transaction: {
        reference: transaction.reference,
        amount: transaction.amount / 100,
        status: transaction.status,
      },
    });
  } catch (error) {
    console.error("[Verify Payment] Error:", error.message);

    if (error.response) {
      console.error(
        "[Verify Payment] Paystack API error:",
        error.response.data
      );
      return res.status(error.response.status).json({
        success: false,
        message: "Paystack verification failed",
        error: error.response.data.message,
      });
    }

    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// Paystack webhook endpoint
app.post("/api/webhook/paystack", async (req, res) => {
  try {
    // Verify webhook signature
    const hash = crypto
      .createHmac("sha512", PAYSTACK_SECRET_KEY)
      .update(JSON.stringify(req.body))
      .digest("hex");

    if (hash !== req.headers["x-paystack-signature"]) {
      console.error("[Webhook] Invalid signature");
      return res.status(401).json({
        success: false,
        message: "Invalid signature",
      });
    }

    const event = req.body;
    console.log("[Webhook] Event received:", event.event);

    // Handle charge.success event
    if (event.event === "charge.success") {
      const transaction = event.data;
      const reference = transaction.reference;

      console.log("[Webhook] Processing successful charge:", reference);

      // Check if order already exists
      const { data: existingOrder } = await supabase
        .from("orders")
        .select("id")
        .eq("payment_reference", reference)
        .single();

      if (existingOrder) {
        console.log("[Webhook] Order already exists");
        return res.json({ success: true, message: "Already processed" });
      }

      // Extract metadata
      const metadata = transaction.metadata || {};
      const customFields = metadata.custom_fields || [];

      const getFieldValue = (variableName) => {
        const field = customFields.find(
          (f) => f.variable_name === variableName
        );
        return field ? field.value : null;
      };

      // Create order
      const orderData = {
        user_id: getFieldValue("user_id"),
        payment_reference: reference,
        amount: transaction.amount / 100,
        currency: transaction.currency,
        status: "pending",
        payment_status: "paid",
        offer_name: getFieldValue("offer_name"),
        network: getFieldValue("network"),
        recipient_phone: getFieldValue("recipient_phone"),
        buy_for_self: getFieldValue("buy_for_self") === "Yes",
        customer_email: transaction.customer.email,
        payment_channel: transaction.channel,
        paid_at: transaction.paid_at,
        created_at: new Date().toISOString(),
      };

      const { data: order, error } = await supabase
        .from("orders")
        .insert(orderData)
        .select()
        .single();

      if (error) {
        console.error("[Webhook] Error creating order:", error);
        return res.status(500).json({
          success: false,
          message: "Failed to create order",
        });
      }

      console.log("[Webhook] Order created:", order.id);

      // TODO: Trigger fulfillment
    }

    res.json({ success: true });
  } catch (error) {
    console.error("[Webhook] Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Webhook processing failed",
      error: error.message,
    });
  }
});

// Get order by reference
app.get("/api/order/:reference", async (req, res) => {
  try {
    const { reference } = req.params;

    const { data: order, error } = await supabase
      .from("orders")
      .select("*")
      .eq("payment_reference", reference)
      .single();

    if (error || !order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    res.json({
      success: true,
      order: order,
    });
  } catch (error) {
    console.error("[Get Order] Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Failed to fetch order",
      error: error.message,
    });
  }
});

// Get user orders
app.get("/api/orders/user/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    const limit = parseInt(req.query.limit) || 50;

    const { data: orders, error } = await supabase
      .from("orders")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) {
      return res.status(500).json({
        success: false,
        message: "Failed to fetch orders",
        error: error.message,
      });
    }

    res.json({
      success: true,
      orders: orders || [],
      count: orders ? orders.length : 0,
    });
  } catch (error) {
    console.error("[Get User Orders] Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Failed to fetch orders",
      error: error.message,
    });
  }
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Endpoint not found",
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error("[Error]", err);
  res.status(500).json({
    success: false,
    message: "Internal server error",
    error: err.message,
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`\n🚀 ExpressData Backend Server running on port ${PORT}`);
  console.log(`📍 Health check: http://localhost:${PORT}/health`);
  console.log(
    `💳 Verify payment: POST http://localhost:${PORT}/api/verify-payment`
  );
  console.log(`🔔 Webhook: POST http://localhost:${PORT}/api/webhook/paystack`);
  console.log(`\n✅ Server started at ${new Date().toISOString()}\n`);
});

module.exports = app;
