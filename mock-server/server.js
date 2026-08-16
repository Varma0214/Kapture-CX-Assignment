/**
 * Kapture Collections Voicebot — Mock Webhook Server
 * Implements: verify_customer, log_promise_to_pay, send_payment_link,
 *             escalate_to_agent, mark_disposition
 *
 * Run:   npm install && npm start
 * Expose: ngrok http 3000
 * Point Vapi tool "server.url" fields at https://<ngrok-id>.ngrok-free.app/webhook
 */

const express = require('express');
const app = express();
app.use(express.json());

// --- In-memory "database" (swap for Postgres/Redis in production) ---
const accounts = {
  'ACC-88392': {
    customer_name: 'Rahul Sharma',
    loan_type: 'Personal Loan',
    overdue_amount: 8499,
    dpd: 12,
    // Mock valid verification codes for this account
    valid_codes: ['1234', '1995'],
  },
};

const callLogs = []; // append-only log of every tool call, for observability

function maskName(name) {
  if (!name) return name;
  const parts = name.split(' ');
  return parts.map((p, i) => (i === 0 ? p : p[0] + '*'.repeat(Math.max(p.length - 1, 1)))).join(' ');
}

function logEvent(event) {
  const entry = { ...event, timestamp: new Date().toISOString() };
  callLogs.push(entry);
  console.log('[LOG]', JSON.stringify(entry));
}

app.post('/webhook', (req, res) => {
  const { message } = req.body;

  if (!message || message.type !== 'tool-calls') {
    // Other Vapi lifecycle events (status-update, end-of-call-report, etc.)
    return res.status(200).json({ status: 'acknowledged' });
  }

  const results = message.toolCalls.map((toolCall) => {
    const { name, arguments: args } = toolCall.function;
    const callId = toolCall.id;
    let result = {};

    console.log(`[TOOL CALL] ${name}`, args);

    switch (name) {
      case 'verify_customer': {
        const account = accounts[args.account_id];
        const ok = account && account.valid_codes.includes(String(args.verification_code));
        result = ok
          ? { verified: true, message: 'Identity verified successfully.' }
          : { verified: false, message: 'Verification failed. Incorrect code.' };
        logEvent({
          tool: 'verify_customer',
          account_id: args.account_id,
          verified: ok,
          // never log the raw code in plaintext
        });
        break;
      }

      case 'log_promise_to_pay': {
        result = {
          success: true,
          ptp_id: `PTP-${Math.floor(1000 + Math.random() * 9000)}`,
          confirmed_date: args.ptp_date,
          amount: args.amount,
        };
        logEvent({ tool: 'log_promise_to_pay', account_id: args.account_id, ...result });
        break;
      }

      case 'send_payment_link': {
        result = {
          success: true,
          message: `Payment link sent via ${args.channel} to registered mobile number.`,
        };
        logEvent({ tool: 'send_payment_link', account_id: args.account_id, channel: args.channel });
        break;
      }

      case 'escalate_to_agent': {
        result = {
          success: true,
          ticket_id: `ESC-${Math.floor(1000 + Math.random() * 9000)}`,
          reason: args.reason,
        };
        logEvent({ tool: 'escalate_to_agent', account_id: args.account_id, reason: args.reason });
        break;
      }

      case 'mark_disposition': {
        result = {
          success: true,
          disposition_logged: args.status,
          timestamp: new Date().toISOString(),
        };
        logEvent({
          tool: 'mark_disposition',
          account_id: args.account_id,
          status: args.status,
          notes: args.notes || null,
        });
        break;
      }

      default:
        result = { success: false, message: 'Unknown function call' };
    }

    return { toolCallId: callId, result: JSON.stringify(result) };
  });

  return res.status(200).json({ results });
});

// Simple observability endpoint — not part of Vapi's contract, useful for the demo/README
app.get('/logs', (req, res) => {
  res.status(200).json(callLogs);
});

app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Kapture mock collections webhook running on port ${PORT}`);
});
