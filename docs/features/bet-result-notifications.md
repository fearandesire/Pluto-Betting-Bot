# Bet result notifications

Khronos tells Pluto when a single bet settles, and Pluto tries to send the bettor a direct message. Won and lost bets get a result DM. A refunded bet gets a refund DM that gives a reason for the refund.

## Routes

`POST /notifications/bets/results` accepts two shapes.

- A durable delivery envelope with `kind: "h2h_result"` answers `202` once it is accepted: either stored and queued, or matched to an existing delivery with the same payload, which is returned and, if it is still `queued` or `retryable_failed`, submitted to the queue again under the same job id. See [Durable notification receiver](durable-notification-receiver.md). This kind carries one bet whose `result` is `won` or `lost`; it has no refund shape.
- A legacy batch with `winners`, `losers` and `pushes` is processed before the route answers. `winners` and `losers` may be null and `pushes` may be omitted. It answers `200` with `{ "success": true }` when processing finishes, `422` when validation fails, and `500` when processing throws. A DM that fails for one user is logged and does not fail the request, so a `200` means Pluto attempted the DMs, not that each one arrived. A body that has a `delivery_id` but is not a valid envelope answers `422` and is not treated as a legacy batch.

On this endpoint, refunds reach users only through the legacy batch, as entries in `pushes`.

## Refund reasons

A legacy batch may carry a top-level `refund_reason`, which applies to every entry in its `pushes`. Pluto reads it with its own schema in `notification-utils.ts`, so it works whether or not the installed `@pluto-khronos/types` keeps the field. An absent value does not stop Pluto from attempting the DM; it uses the tie wording. A value Pluto does not recognize reads as `void`: a plain cancellation with no reason line, never a tie. Member-facing copy never says a bare "void" or "push".

Every refund DM says the bet won't count for or against the member and that their stake was returned.

| `refund_reason` | DM title | Body |
| --- | --- | --- |
| `tie` or absent | 🔄 Tie game | Your bet on <team> ended in a tie: it won't count for or against you. Your <stake> was returned. |
| `postponed` | 🔄 Bet cancelled | Your bet on <team> was cancelled: it won't count for or against you. Your <stake> was returned. The game was postponed. |
| `cancelled` | 🔄 Bet cancelled | As above, ending "The game was cancelled." |
| `abandoned` | 🔄 Bet cancelled | As above, ending "The game was abandoned." |
| `void` or unknown | 🔄 Bet cancelled | As above, with no reason line. |

In `/mybets` history, `MyBetsFormatterService` shows a refunded bet as "Cancelled: refunded `$x`", with " · game postponed", " · game cancelled" or " · game abandoned" when the reason is known. An explicit `tie` reads "Tie: refunded `$x`". A bet with no recorded reason reads "Refunded `$x`": refunds made before Khronos stored a reason include postponed games, so Pluto doesn't guess.

The refund DM is a Components V2 message built by `refundResultPayload` in `src/lib/discord/builders/notifications.ts`. Below the title and reason it shows the team selected, the refunded amount and the bet id. Won and lost DMs are still classic embeds built by `betResultEmbed`.

Pluto decides nothing about refunds. Khronos voids the bet, credits the stake and chooses the reason; Pluto only words the message.
