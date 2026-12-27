# Evaluation

`npm run eval` plays the 300 sample conversations through the real agent, with a mock TMS, and compares what reached the TMS with the gold outcome. It does not use the LLM.

| Outcome | Correct |
|---|---|
| New slot | 97 of 97 |
| Address update | 55 of 55 |
| Prepaid | 31 of 31 |
| Return | 26 of 26 |
| No reply: one reminder, then the desk | 21 of 21 |
| Abuse: close politely | 20 of 20 |
| Off-topic: steer back | 18 of 18 |
| Discount or refund: no promise | 17 of 17 |
| Opt-out | 15 of 15 |
| **All** | **300 of 300** |

By language: English 94 of 94, Hinglish 88 of 88, Hindi 69 of 69, Tamil 49 of 49. Raw output is in [eval-results.json](eval-results.json).

**Read this score with care.** The rules were written while looking at these samples, and the samples reuse a small set of phrasings. It shows that nothing is broken, not how the agent does on new customers. The tests in `test/agent.test.js` add harder messages, and real accuracy has to be measured on real chats.

A gold day that falls on a Sunday counts as correct if the agent books the next working day.

## Cost per rescued shipment

₹118.90 of messages for 183 rescues is **₹0.65 per rescued shipment**, against ₹150 to ₹200 for a return.

| Assumption | Value | Basis |
|---|---|---|
| Each message we send | ₹0.145 | India rate for utility and service messages from October 2026, as [published by AiSensy](https://m.aisensy.com/blog/whatsapp-pricing-update-october-2026/). Free monthly allowances are ignored |
| One LLM call | ₹0.05 | Estimate, to be replaced with the provider's invoice |
| One desk takeover | ₹15 | Estimate of about 5 minutes of desk time |

The figure leaves out hosting and platform fees. In the samples, 93% of customers reply. In real life far fewer will, and unanswered messages still cost money. If only 20% of contacted customers were rescued, at three messages each, the cost would be about ₹2.20, before any desk time.
