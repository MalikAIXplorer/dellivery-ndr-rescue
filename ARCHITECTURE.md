# Architecture

One Node.js process, SQLite, and no npm dependencies.

```mermaid
flowchart LR
  TMS[(Dellivery TMS)] -- "poll every 5 min + webhook" --> Jobs[jobs.js]
  Jobs --> Agent[agent.js]
  Chat[Customer web chat] <--> Server[server.js]
  Eval[Evaluation hooks] <--> Server
  Console[Ops console] <--> Server
  Server <--> Agent
  Agent --> Understand[understand.js + address.js]
  Agent -. "unclear, masked, no address" .-> LLM[LLM, optional]
  Agent --> Outcomes[outcomes.js]
  Outcomes -- "Idempotency-Key" --> Client[tms.js] --> TMS
  Agent <--> DB[(SQLite)]
  Outcomes <--> DB
```

## Files

| File | Job |
|---|---|
| `src/tms.js` | TMS client: rate limit, retries, pagination, idempotency keys |
| `src/outcomes.js` | Writes each decision to the TMS once; saves it first, retries later |
| `src/agent.js` | The conversation: what to ask next, when to write, when to stop |
| `src/understand.js` | Finds language, intent, day and slot in a message |
| `src/address.js` | Finds house line, landmark and pincode in a message |
| `src/dates.js` | Booking rules: IST, today to 3 days ahead, no Sundays |
| `src/messages.js` | Every sentence the agent can send, in four languages |
| `src/llm.js` | Optional classifier for messages the rules do not understand |
| `src/pii.js` | Masking for logs and LLM prompts |
| `src/jobs.js` | Feed sync, first messages, reminder, handover, retry of pending writes |
| `src/server.js` | HTTP routes for chat, console, webhook and evaluation |
| `src/metrics.js`, `src/db.js`, `src/config.js`, `src/demo.js` | Metrics, storage, settings, simulated customers |

## One conversation

1. An NDR arrives. `reasonOf` picks the opening for its reason code, in the customer's language.
2. Each customer message goes through `understand` and `parseAddress`, which return signals, not decisions.
3. `respond` handles the urgent signals first: STOP, human takeover, abuse, then discount requests.
4. `advance` updates the draft and asks for the first missing detail.
5. When the draft is complete, the agent reads it back and waits for a yes.
6. `commit` writes payment mode, then address, then the slot. Each success adds one sentence to the reply.

Messages for one conversation are processed in order (`inOrder`), so two quick "yes" messages cannot commit twice.

## Why a write never happens twice

The TMS sometimes applies a write and then loses the response, so "it failed" and "it worked but we did not hear" look the same.

1. Before the first call, the write is saved as `pending` with its key. The key is a hash of shipment, action, content, and the number of earlier completed writes of that kind.
2. Every retry sends the same key, so the TMS returns the first result and does not act again.
3. If all six attempts fail, we read the shipment. If the change is there, it is done.
4. If not, the customer is told it is noted but **not** that it is booked. A job retries every 30 seconds with the same key and then confirms in the chat.
5. Asking for the slot that is already booked writes nothing.
6. A real change of mind gets a new key. It replaces any older pending write, so a late retry cannot bring back the old slot.

The count in the key matters for "Monday, then Tuesday, then Monday again". Without it, the third write would reuse the first key and the TMS would ignore it.

## Rate limit

One sliding window per TMS key allows 28 calls a minute, below the limit of 30. The feed sync may use only half of it, so a customer confirming a slot does not wait behind 40 pages of sync. A 429 waits for `Retry-After`.

## Rules first, LLM second

Rules handle the message whenever they recognise something. The LLM is asked only when they find nothing, and it returns one label from a fixed list. It never writes to customers.

- **Safety:** customers only ever see text from `messages.js`, so no prompt injection can produce a refund promise.
- **Privacy:** names and phone numbers are masked, and a message that looks like an address is never sent.
- **Uptime and cost:** the agent works fully without an LLM key.

The cost is that new phrasings need new rules or the LLM. The console shows unclear messages as "Redirected" events, which is the list to learn from.

## Trade-offs

| Choice | Gain | Cost |
|---|---|---|
| SQLite in one process | Simple to run and to read | One instance only. On a host without a disk, history is lost on restart |
| Always confirm before writing | No wrong bookings from a misreading | One extra message |
| Polling plus webhook | No missed NDRs | Up to 5 minutes' delay when the webhook drops an event |
| Chat link id is the access token | No login for customers | Anyone with the link can read that chat |

**After a restart without a disk:** TMS state is safe, and repeated writes are still recognised, because keys are derived from content rather than random. Chat history and our customer-level STOP list are lost, although the TMS flag on each shipment remains. Production needs Postgres.

## Known limits

- STOP covers all of a customer's shipments for live outreach. The sandbox gives every test NDR the same phone number, so conversations started through the evaluation hook check only that shipment's own flag.
- No quiet hours yet.
- The web chat stands in for WhatsApp. A real channel would replace `send` and the chat route.
- The console is open unless `OPS_PASSWORD` is set. The demo holds only sandbox data.
