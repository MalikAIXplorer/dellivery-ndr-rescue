# Dellivery NDR Rescue

When a cash-on-delivery parcel cannot be delivered, this agent messages the customer on a WhatsApp-style chat in English, Hindi, Hinglish or Tamil. It agrees a new slot, a corrected address, online payment or a return, and writes the result to the Dellivery TMS exactly once. The ops team watches every conversation and can take over.

- [Discovery note](docs/discovery.md): users, metrics, scope, risks
- [Architecture](ARCHITECTURE.md): how it works and why
- [Evaluation](docs/evaluation.md): accuracy on the 300 samples and cost per rescue

## Try it

1. Open the live link. The console fills with failed deliveries from a TMS sandbox.
2. Press **Create a test delivery** and choose a reason and language. The customer's chat opens in a new tab.
3. Reply as the customer, for example `kal shaam ko bhej do`, then `haan`.
4. Back in the console, open the conversation to see the timeline, including the TMS's own events. Press **Take over** to answer as the ops team, or **Open the customer's side** to write as the customer.

Conversations marked "Simulated customer" are sample customers from the pilot pack, played through the same agent.

## Run it

Needs Node.js 22.13 or later. There is nothing to install.

```sh
EVAL_HOOKS=1 DEMO_CUSTOMERS=45 npm start   # http://localhost:3000
npm test                                   # failures, conversations, API, LLM fallback
npm run eval                               # the 300 sample conversations
```

Without `TMS_API_KEY`, the app creates its own sandbox tenant on first start.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `EVAL_HOOKS` | off | Turns on `/api/eval/...` |
| `TMS_API_KEY` | created on first start | Tenant shown in the console |
| `LLM_API_KEY` | none | Optional. Helps with messages the rules do not understand |
| `LLM_BASE_URL`, `LLM_MODEL` | Groq for `gsk_` keys, otherwise Gemini | Any OpenAI-compatible provider. `/healthz` shows whether calls succeed |
| `OPS_PASSWORD` | none | Password for the console (any user name) |
| `REMINDER_MINUTES`, `HANDOFF_MINUTES` | 30, 60 | Wait before the reminder, then before the desk takes over |
| `OUTREACH_LIMIT` | 60 | Conversations opened per sync |
| `OUTREACH_TOTAL` | no cap | Total conversations opened from the feed. The demo uses 30, because nobody real is there to answer |
| `DEMO_CUSTOMERS` | 0 | Simulated customers to play on first start |
| `DB_PATH` | `./ndr.db` | SQLite file. Use a persistent disk in production |

Brand tone, languages and allowed actions are in [config/brands.json](config/brands.json).

## Evaluation hooks

```sh
curl -X POST $URL/api/eval/conversations -H 'Content-Type: application/json' \
  -d '{"awb": "DLV...", "tms_api_key": "tms_..."}'
# {"conversation_id": "...", "messages": [{"text": "..."}]}

curl -X POST $URL/api/eval/conversations/$ID/messages -H 'Content-Type: application/json' \
  -d '{"text": "kal shaam ko bhej do"}'
# {"messages": [{"text": "..."}]}
```

The reply is returned after any TMS write has finished. After STOP, `messages` is empty.

## Deploy

[`render.yaml`](render.yaml) describes a free Render web service. The free plan has no disk, so chat history resets when the service restarts. TMS data is not affected.

Free services sleep after 15 minutes without traffic, so the app requests its own public address every 10 minutes to stay awake. If it is ever asleep, the first request takes up to a minute.
