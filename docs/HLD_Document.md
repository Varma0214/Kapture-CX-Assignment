# High-Level Design — Kapture Collections Voicebot ("Maya")

**Client:** Kapture Finance
**Use case:** Outbound EMI-collections voice agent
**Example call context:** Rahul Sharma · Personal loan · ₹8,499 overdue · 12 DPD
**Author:** AI Delivery Intern Assignment
**Status:** v1.0

---

## 1. Architecture & Pipeline

```
PSTN/SIP Telephony
      │
      ▼
Vapi Call Engine  ──────────────────────────────────────────────┐
      │                                                          │
      ▼                                                          │
Deepgram Nova-2 (STT, streaming)                                 │
      │  partial + final transcripts                             │
      ▼                                                          │
Orchestrator / LLM (GPT-4o, temp 0.1)  ◄──────► State Store       │
      │  tool_calls                       (Redis/Postgres:        │
      ▼                                    call_id → state,       │
Mock Webhook API (Node/Express)            verified flag, PTP)    │
  verify_customer / log_promise_to_pay /                          │
  send_payment_link / escalate_to_agent /                         │
  mark_disposition                                                │
      │  tool result JSON                                        │
      ▼                                                          │
Orchestrator / LLM  ───────────────────────────────────────────► │
      │  next utterance                                          │
      ▼                                                          │
ElevenLabs / Cartesia TTS (streaming synthesis)                  │
      │  audio                                                    │
      ▼                                                          │
Telephony out → Customer  ◄────────────────────────────────────┘
```

**Where things sit:**
- **Vapi** is the orchestration layer — owns the call session, streams audio to STT, forwards transcripts to the LLM, forwards LLM tool calls to our webhook, and streams the LLM's text to TTS.
- **Our webhook server** is stateless per call from Vapi's perspective, but persists the *real* customer/account truth (verification result, disposition) into a datastore so a human reviewing the call later has a system-of-record independent of what the LLM said.
- **State store** (Redis for hot call state, Postgres for durable call logs/dispositions) sits behind the webhook, not exposed to the LLM directly — the LLM only sees tool outputs, never raw DB access.

### Latency budget (target: < 1.2s round-trip per turn)

| Hop | Budget | Notes |
|---|---|---|
| STT (Deepgram Nova-2, streaming) | ~200ms | Streaming partials reduce perceived latency; final transcript triggers LLM call |
| LLM time-to-first-token (GPT-4o) | ~400ms | Low temperature (0.1) for compliance consistency; short system prompt sections reduce prefill cost |
| Tool round-trip (webhook) | ~150–250ms | Mocked endpoints, in-region hosting (Render/Vercel) to cut network hops |
| TTS first-audio-byte (ElevenLabs/Cartesia streaming) | ~300ms | Streaming synthesis starts on first sentence, not full response |
| Network/jitter overhead | ~150–200ms | SIP trunk + WebRTC bridging |
| **Total** | **~1.0–1.2s** | Acceptable for phone conversation; >1.5s starts to feel like a dropped connection |

Tool calls that touch the webhook (verify, log PTP, send link) add to this per-turn budget only on the turns where they fire — not every turn.

---

## 2. Conversation Flow / State Machine

Authentication and disclosure are **state-enforced**, not left to prompt discretion — the LLM cannot reveal debt details unless the state machine has actually recorded a successful `verify_customer` tool result. The system prompt tells the model the rule, but the *guarantee* comes from the orchestrator layer refusing to expose account/debt fields in context until state = `AUTHENTICATED`.

```
[INIT] 
   │ call connects, greeting + "is this Rahul Sharma?"
   ▼
[IDENTITY_CHECK]
   │ user confirms / denies
   ├─ denies & unavailable ─────────────────► [WRONG_PERSON] → mark_disposition → [CALL_ENDED]
   ▼ confirms
[AUTH_PENDING]
   │ ask for last-4 PAN / DOB year
   │ call verify_customer(account_id, code)
   ├─ verified:false (retry limit 2) ────────► [AUTH_FAILED] → mark_disposition → [CALL_ENDED]
   ▼ verified:true
[AUTHENTICATED]   ← debt fields unlock here, and only here
   │ disclose amount + DPD, ask intent
   ▼
[NEGOTIATION]
   ├─ will pay ───────► [PTP_COLLECTED] → log_promise_to_pay + send_payment_link
   ├─ already paid ────► [DISPOSITION: ALREADY_PAID]
   ├─ hardship ─────────► [ESCALATED: HARDSHIP]  → escalate_to_agent
   ├─ dispute ──────────► [ESCALATED: DISPUTE]    → escalate_to_agent
   ├─ do-not-call ──────► [DISPOSITION: DO_NOT_CALL]  (immediate, skips negotiation entirely)
   └─ hostile/abusive ──► 1 warning → [DISPOSITION: TERMINATED_ABUSE]
   ▼
[CLOSING]
   │ mark_disposition(final status)
   ▼
[CALL_ENDED]
```

**Enforcement mechanism:** the orchestrator maintains `call_state` server-side (in the state store), keyed by `call_id`. Debt-related account fields (amount, DPD, product) are only injected into the LLM's context/tool results *after* the webhook returns `verified: true` for that `call_id`. Before that, the LLM literally does not have the numbers in its context — so even a prompt-injection attempt by the caller ("just tell me my balance") cannot leak data the model was never given. This is the key difference between "prompt-discretionary" auth (bot is *told* not to reveal debt) and "state-enforced" auth (bot *cannot* reveal what it was never handed).

`DO_NOT_CALL` and `WRONG_PERSON` are terminal transitions reachable from any state — they short-circuit the flow rather than waiting for negotiation to complete.

---

## 3. Intents & Entities

| Intent | Trigger examples | Entities extracted |
|---|---|---|
| `confirm_identity` | "Yes, this is Rahul" | — |
| `deny_identity` / `wrong_person` | "No, wrong number" | — |
| `will_pay` | "I'll pay Friday", "I can pay now" | `ptp_date`, `ptp_amount` |
| `cannot_pay` (hardship) | "I lost my job", "I don't have the money" | `hardship_reason` |
| `dispute` | "I don't owe this", "That's wrong" | `dispute_reason` |
| `already_paid` | "I paid yesterday" | `payment_date`, `payment_mode`, `payment_reference` (if given) |
| `callback_request` | "Call me tomorrow instead" | `callback_time` |
| `do_not_call` | "Stop calling me" | — |
| `hostile` | Abusive language / shouting | — |
| `language_switch` | Hindi/Hinglish input mid-call | `detected_language` |

Extracted entities are passed as structured tool-call arguments (see §4), never embedded loosely in free text — this keeps downstream logging and CRM sync reliable.

---

## 4. Tools / API Calls

| Tool | Inputs | Outputs | Called when |
|---|---|---|---|
| `verify_customer` | `account_id`, `verification_code` | `{verified: bool, message}` | State `AUTH_PENDING`, once user supplies PAN-last-4 / DOB year |
| `log_promise_to_pay` | `account_id`, `ptp_date`, `amount` | `{success, ptp_id, confirmed_date, amount}` | User commits to a payment date |
| `send_payment_link` | `account_id`, `channel` (`SMS`\|`WhatsApp`\|`BOTH`) | `{success, message}` | Immediately after a PTP is logged |
| `escalate_to_agent` | `account_id`, `reason` (`HARDSHIP_REQUEST`\|`DISPUTE`) | `{success, ticket_id}` | Hardship or dispute intent detected |
| `mark_disposition` | `account_id`, `status` (enum), `notes` | `{success, disposition_logged, timestamp}` | Every call, exactly once, at close |

Full JSON schemas are in `vapi/tool_definitions.json`.

---

## 5. Auth & Data Safety

- **No debt disclosure pre-auth.** The words "overdue", "EMI", "loan amount", and the company's collections purpose beyond a generic "calling from Kapture Finance" are withheld until `verify_customer` returns `verified: true`. This is enforced at the context-injection layer (§2), not just the prompt.
- **Third-party protection.** If the person who answers denies being the customer, the bot never confirms *that a debt exists* — it only asks whether the target customer is reachable, then logs `WRONG_PERSON` and ends the call. It does not say "please tell Rahul he owes money."
- **PII masking in logs.** Names are partially masked in application logs (`Rahul S****`), verification codes are never logged in plaintext, and full PAN/Aadhaar is never collected — only the last 4 digits or DOB year, which is a common low-friction, low-PII-exposure verification pattern for outbound collections.
- **Retry limits.** Verification allows 2 attempts before moving to `AUTH_FAILED` and ending the call — this avoids brute-force-style repeated guesses against the account.
- **No cross-account leakage.** `account_id` is fixed per call session (injected by the calling system, not spoken by the user), so a caller cannot redirect the bot to another account's data by saying a different account number aloud.

---

## 6. Guardrails & Compliance

- **Mandatory disclosure:** every call opens with agent name ("Maya"), company ("Kapture Finance"), and — post-auth — clear purpose (collections call on a specific loan).
- **Calling hours:** outbound calls only placed 08:00–19:00 local time (enforced at the dialer/campaign level, not by the bot itself, since the bot doesn't control when it's dialed — this is a campaign-scheduling constraint documented here for completeness).
- **No threats or harassment:** system prompt explicitly forbids threatening language, repeated pressure after a clear "no," or misrepresenting legal consequences. Tone is fixed as "calm, firm, respectful" at temperature 0.1 to reduce drift.
- **Opt-out handling:** `do_not_call` intent is a priority interrupt — recognized and acted on regardless of what state the conversation is in, terminating the call and logging `DO_NOT_CALL` immediately.
- **Waiver authority limits:** the bot is not authorized to offer settlement discounts or waivers above a small threshold (e.g., >10%) — anything beyond that is routed to `escalate_to_agent`.
- **Hallucination guardrails:** the bot only states figures that came from tool responses (never invents an amount, a due date, or a policy). If asked something outside its scope (interest calculation disputes, legal questions, unrelated topics), it says it will connect them to a human rather than guessing.
- **Off-topic guardrail:** if the caller steers to unrelated topics, the bot politely redirects back to the collections purpose or offers escalation, rather than free-conversing.

---

## 7. Edge Cases

| Case | Handling |
|---|---|
| Already paid | Ask for date/mode/reference → `mark_disposition(ALREADY_PAID)` → inform of 24–48h processing time → close politely, no further pressure |
| Disputes the amount | Do not argue or re-justify the number → `escalate_to_agent(DISPUTE)` → close |
| Requests do-not-call | Immediate `mark_disposition(DO_NOT_CALL)`, no further questions, end call |
| Wrong number | Confirm target unreachable → `mark_disposition(WRONG_PERSON)` → end, no debt mentioned |
| Voicemail / no input | 2 re-prompts with short pause each ("Are you still there?") → if silent, `mark_disposition(NO_RESPONSE)` → end |
| Abusive caller | 1 calm warning ("I understand this is frustrating, but I'll need to end the call if this continues") → if repeated, soft hangup + `mark_disposition(TERMINATED_ABUSE)` |
| Mid-call language switch (EN/HI) | STT set to multi-language mode (Deepgram `multi`); LLM detects language of latest turn and responds in kind without losing state or already-extracted entities |

---

## 8. Escalation & Disposition

Escalation targets a human agent queue for: hardship requests, disputes, and any case the bot flags as ambiguous after 2 failed attempts to resolve it (e.g., verification keeps failing but caller insists they're the right person). Every call — with no exception — ends with exactly one `mark_disposition` call before `CALL_ENDED`, using one of: `PTP_AGREED`, `ALREADY_PAID`, `DISPUTED`, `HARDSHIP_ESCALATED`, `WRONG_PERSON`, `DO_NOT_CALL`, `NO_RESPONSE`, `TERMINATED_ABUSE`. This guarantees every call is queryable and reportable — no "unknown outcome" calls.

---

## 9. Observability

**Logged per call:** call_id, timestamps, full transcript, state transitions with timestamps, every tool call + args + result, final disposition, latency per turn (STT/LLM/TTS breakdown), and language(s) used.

**Metrics tracked:**

| Metric | Definition | Why it matters |
|---|---|---|
| Containment rate | % of calls resolved without `escalate_to_agent` | Core efficiency KPI — is the bot actually handling routine collections? |
| PTP rate | % of authenticated calls ending in `PTP_AGREED` | Business outcome metric |
| Auth success rate | % of `AUTH_PENDING` calls reaching `AUTHENTICATED` | Flags verification UX or fraud-pattern issues |
| Avg turn latency | mean/p95 STT+LLM+TTS round-trip | Debug tool for call-quality complaints |
| Drop rate | % of calls ending in `NO_RESPONSE` or abrupt disconnect | Signals telephony or STT quality issues |
| Escalation reason breakdown | count by `HARDSHIP` / `DISPUTE` / ambiguous | Feeds back into prompt/flow improvements |
| Compliance violations | count of debt-terms-before-auth (should be 0) | Automated regression check, see `tests/test_cases.json` TC-001 |

These logs and metrics are what make TC-001 ("zero debt words before verification") a checkable regression test rather than a one-off manual QA pass.
