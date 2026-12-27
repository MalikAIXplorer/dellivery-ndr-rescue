# Discovery note: NDR rescue pilot

Sources: the client brief, the kick-off call (Ritu, Karan, Fatima) and the pilot pack (2,000 NDR events, 300 conversations).

## Users

| User | What they need |
|---|---|
| Customer with a failed delivery | A quick fix in their own language, no spam, and a way out (STOP) |
| NDR desk (40 people, Fatima) | To see every conversation, step in, and stop making routine calls |
| Ops head (Ritu) | Rescue numbers and cost per rescue; no couriers penalised for double bookings |
| TMS team (Karan) | A client that respects 30 calls a minute and never writes twice |
| Brands | Fewer returns, and no promises made in their name |

## Today

About 18% of COD orders fail on the first attempt. The desk works from a spreadsheet and calls customers. It reaches about 35% of them, usually after the courier has marked the parcel for return. Each return costs the brand ₹150 to ₹200.

What the 2,000 events show:

| Reason | Events | Share | Conversation we start |
|---|---|---|---|
| Customer not reachable | 757 | 38% | Offer a new slot |
| Address issue | 462 | 23% | Collect house number, landmark, pincode |
| Asked for later | 270 | 14% | Pick the day and slot |
| Refused | 266 | 13% | Ask once; about half are "not ordered" |
| Cash not ready | 245 | 12% | Offer online payment, or a day with cash |

613 of the 2,000 have no preferred language, so the first message is a guess from the city and the agent then follows the customer.

## Success metrics

| Metric | Today | Target | How it is measured |
|---|---|---|---|
| RTO rate on pilot brands | 31% | below 24% in 4 weeks | RTO confirmed ÷ shipped, by brand, from the TMS |
| Re-attempt success | not measured | above 70% | Delivered ÷ re-attempts booked by the agent, from the TMS |
| Median time to resolve | not measured | under 2 hours | First message to TMS write |
| Contacted within 30 minutes | not measured | 95% | Failed attempt to first message |
| Cost per rescued shipment | not measured | under ₹10 | Message, LLM and desk cost ÷ rescued |

Guardrails, all zero: double bookings, messages after STOP, promises of money, addresses or phone numbers sent to an LLM.

"Rescued" in the console means the TMS accepted a new slot, address or payment mode. It is a leading indicator. Only delivery proves a rescue, and the sandbox does not simulate delivery.

## Scope

**In the pilot:** five reason codes; English, Hindi, Hinglish and Tamil; new slot, address correction, prepaid switch, return, opt-out; one reminder; ops console with takeover; per-brand tone, languages and allowed actions.

**Not in the pilot, and why**

- **Real WhatsApp.** Template approval takes longer than five days. The web chat uses the same agent, so only the channel changes.
- **Voice calls.** They need consent and calling-hour rules. The desk keeps no-reply cases.
- **Taking payment.** The TMS sends the link.
- **Changing the order or refunds.** These belong to the brand.
- **Moving a parcel out of return.** The TMS has no such call, so the desk handles it.

## Decisions taken from the call

- Always poll, because the webhook drops events. The webhook only makes us faster.
- Read every change back and wait for a yes. A wrong slot costs more than one extra message.
- If a customer insists they did not order, mark it for return. Mention once that a family member may have ordered.
- Check the pincode before writing the address.
- After one reminder with no reply, the desk takes over.

## Risks

| Risk | Response |
|---|---|
| A write succeeds but its response is lost, then is sent again | One Idempotency-Key per decision, saved before the first call and reused for every retry |
| The agent misreads a message | Nothing is written without a yes; returns get a stronger warning; three unclear messages go to the desk |
| Customers think it is a scam | Name the brand, item and amount; never ask for card details or OTP |
| 30 calls a minute is too low at scale | It allows roughly 10 to 15 rescues a minute per key. Ask Karan for a higher limit or a bulk feed before adding brands |
| STOP is recorded per shipment in the TMS | We also keep our own list per customer. Ask for a customer-level opt-out |
| Sample conversations are cleaner than real ones | In week 1, read 100 real chats a day and fix the most common misses |

## Open questions for Dellivery

1. Which hours may we message customers? The pilot has no quiet hours yet.
2. If an address is fixed but no slot is chosen, should the courier try the next working day?
3. Who follows up when a prepaid link is not paid before the visit?
