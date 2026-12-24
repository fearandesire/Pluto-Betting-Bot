# Player props

Khronos selects the day's player props and asks Pluto to post them. Pluto posts each prop to the guild's props channel, records a receipt per outcome, and edits tracked messages when the prop settles. Guild admins control whether and how their server receives props.

## Server commands

`/props` needs the Administrator permission by default and runs only in a server. Every reply is private.

| Subcommand | What it does |
| --- | --- |
| `/props enable channel:<text channel>` | Checks that Pluto can View Channel, Send Messages, Embed Links and Read Message History in the channel, turns posting off, saves the channel as the guild's predictions channel, then sets `PROPS_ENABLED` to true. Posting stays off until the channel save succeeds. Within one Pluto process, enable and disable writes for a guild run one at a time. |
| `/props disable` | Sets `PROPS_ENABLED` to false. |
| `/props status` | Shows the server's own `/props` switch (not set up, enabled, disabled), the autopost toggle on its Khronos settings row, the saved strategy and the post time: `HH:MM UTC` for a server with its own daily time, otherwise the shared schedule. When the row turns the autopost off while `/props` is on, the heading reads paused and the reply says posting is off and that staff manage that setting. Khronos still skips a post for reasons Pluto cannot see, such as the per-sport `PROPS_AUTOPOST_<SPORT>` switch or a post already made today, so enabled plus an on row does not guarantee a post. A guild without a settings row shows the `default` strategy and the shared schedule. |
| `/props strategy strategy:<default\|smart>` | Saves the selection strategy in Khronos. Saving `smart` replies that it is saved and posts as `default` whenever smart cannot run, for example while AI props are off. A `400` from Khronos answers "That strategy is not available for this server yet", a `401` or `403` says Pluto is not allowed to change settings, and a timeout says the save could not be confirmed and points to `/props status`. |
| `/props repost [channel:<text channel>]` | Posts today's props board again, for a server whose board went to a hidden channel or was deleted. Pluto defers the reply and waits up to 150 seconds for Khronos, and cancels the request if it takes longer. `channel` reposts there this one time and never changes the saved props channel; Pluto checks it can View Channel, Send Messages, Embed Links and Read Message History there first. The reply lists how many props were posted, were already in the channel, and were skipped because the game started or the market closed. It adds a note for props waiting to be confirmed (sent, not yet seen posting), props that failed, and a check that could not confirm which posts still exist. Props off answers "Run /props enable", no props channel says to run `/props enable` or use the `channel` option, no board posted in the last 24 hours says there is nothing to repost and points to `/props status`, and a timeout says some props may have been posted, so check the channel and run it again. One repost per server runs at a time within a Pluto process. |

Whether `smart` actually changes selection, and which guilds may use it, is decided in Khronos. `GET /props/settings` returns the saved strategy, the server's autopost toggle and its post time, but no effective strategy, so Pluto reports the saved value with the fallback condition instead of guessing which one runs. The daily post time is stored in Khronos as `HH:MM` UTC; Pluto displays it but has no command to change it.

## Repost board

`/props repost` calls Khronos `POST /props/repost` with the guild and the optional channel. The published `@pluto-khronos/api-client` has no method for it yet, so Pluto calls it through a small subclass of the generated `BaseAPI` (`props-repost-wrapper.ts`) with the same key and configuration; it can switch to the generated `PropsApi` once the client carries `repostProps`.

Before reposting, Khronos asks Pluto which posted messages still exist with `POST /props/messages/verify`. The body is `{guild_id, messages: [{channel_id, message_id}]}`, up to 50 refs, and the answer is `{results: [{channel_id, message_id, state}]}` in the same order. `state` is `present` when Discord returns the message (Pluto bypasses its cache, so a deleted message is not reported present), `missing` when Discord answers Unknown Message or Unknown Channel, and `unknown` for anything else, such as missing permission, a channel that belongs to a different server than `guild_id`, or a failed call. One bad ref never fails the others. A missing or malformed `guild_id`, malformed ids, a non-list body or more than 50 refs answer `422`. The route uses the same API key as `POST /props/daily`.

## Clearing finished posts

`/clearposts` removes Pluto's own Accuracy Challenge posts once every pick on them has a result, or once their game started more than three days ago, so a props channel does not fill up with finished boards. It runs only in a server and every reply is private. Discord shows it to members with Manage Messages by default, and Pluto checks again that the caller has Administrator or Manage Messages for the whole server, because a server can change who sees a command. A Manage Messages overwrite on a single channel is not enough.

| Subcommand | What it does |
| --- | --- |
| `/clearposts now [channel:<text channel>]` | Checks the server's props channel (the predictions channel saved in Khronos), or `channel` for this one run, and deletes the finished posts it finds. The reply counts the posts removed, how many of them never got a full result, the open posts left in place and any that could not be deleted, with the reason: Discord rate limits, missing permissions or another failure. A server with no props channel and no `channel` option is told to run `/props enable`. |
| `/clearposts schedule [time:<HH:MM\|default\|off>]` | With no `time`, shows the server's daily cleanup time. `HH:MM` sets a daily UTC time, `default` goes back to the shared time and `off` stops automatic cleanup. Anything else is refused and nothing changes. |

A post is removed only when Pluto wrote it, it is an Accuracy Challenge post and either its picks are all settled or its game is long past:

- A Components V2 board counts when it has `prop_<outcome uuid>` button rows. It is settled when the text directly above every such row has a line starting `**Result:`. A row that is locked or greyed out without a result keeps the board.
- A legacy embed post counts when it has `prop_` buttons, or when it has no components and its embed is titled `🎯 Accuracy Challenge` with the `🎯 Result` field (grading removed the buttons from older posts). It is settled when its embed has the `🎯 Result` field.
- Every other message is left alone, including other authors and Pluto's other posts.

A post with a pick still open is removed once its game started more than three days ago (`PROP_CLEANUP_STALE_AFTER_DAYS`). Results normally arrive within about a day of the game, so by then none is normally still coming:

- The start is the latest `<t:…>` time the board shows. A legacy embed post shows no date, so it counts as starting seven days after it was posted, the longest a board stays pickable.
- Before removing, Pluto asks Khronos for the game's current start. A game moved to a later date keeps its post, and so does a failed lookup, which is tried again on the next run. When Khronos no longer has the pick, the post's own time stands. A run spends at most two minutes on these lookups; old posts it did not reach are checked on the next run.
- A result that arrives after a post is gone is still recorded by Khronos. Only a later correction posts a notice in the channel.

A deleted Discord message cannot be restored. `/clearposts schedule time:off` stops automatic removal; `/clearposts now` still removes when someone runs it.

Pluto needs View Channel and Read Message History in the channel. With Manage Messages it bulk-deletes posts younger than 14 days, and it deletes older posts, or every post without that permission, one at a time. Discord paces single deletes at about one a second, so clearing hundreds of old posts takes several minutes. Deleting its own messages needs no extra permission. One run checks at most the newest 10,000 messages (`PROP_CLEANUP_MAX_SCAN_MESSAGES`), and the reply says so when it stops at that limit.

Automatic cleanup runs every server at 07:30 UTC unless the server picked another time or turned it off. That is 30 minutes before Khronos's shared daily props post at 08:00 UTC, so the channel is clear before the next board. A server with its own Khronos post time, or a deployment that overrides the props cron, should set a matching cleanup time. The setting lives in Pluto's Redis, in the hash `props:cleanup:schedule` (field: guild id, value: `HH:MM` or `off`, missing means the default). The scheduler checks every 30 seconds once the Discord client is ready. A server is due any time after its UTC time on a day it has not run, so a slow tick or a restart never skips a day. It claims `props:cleanup:run:<guild>:<YYYY-MM-DD>` with `SET NX` (48 hour expiry), so each server is cleaned at most once a day across replicas. A run that Discord rate-limits, or that fails because Discord or Khronos is unavailable, gives the claim back and is tried again after 10 minutes. Missing permissions or a missing channel wait for the next day.

## Daily posting

Khronos sends the day's props to `POST /props/daily` as a durable `prop_post` envelope (see [Durable notification receiver](durable-notification-receiver.md)). Pluto queues one destination per guild and over/under pair and posts each pair as its own message, an embed with Over and Under buttons. The sport is NFL when the prop's `sport_title` contains "nfl" in any letter case, and NBA otherwise. Each delivered pair returns two receipts, one per outcome, both pointing at the same message.

This build posts one message per pair. When a payload carries a `boards` field, Pluto validates it (an invalid one answers `422`) and includes it in the payload hash, but still posts the pairs one message each.

When a tracked posted prop settles, Khronos sends a `prop_settled` envelope to `POST /notifications/props/settled` and Pluto edits the referenced messages. Khronos sends nothing for outcomes it has no tracked post for.

A corrected result re-grades the post like any settlement. If the grade changes, Pluto replies with the previous and updated result and the old and new box score values if both are known and differ. If Khronos can't name a side, Pluto shows the grade instead. The reply includes the tally using the server's chosen noun, or explains that a cancelled pick won't count for or against the member.

The reply posts once per outcome, revision and message: a Redis marker claimed before the send and released if the send fails keeps a retry from posting it twice, and Discord's nonce covers the same window in the message itself. Each message also records the highest revision it has applied, so a retry of an older revision whose notice failed leaves a newer grade and its notice alone. When a correction's notice cannot be sent, both the queued delivery and the legacy non-envelope request fail and are retried; an original settlement keeps the legacy path's log-and-continue behaviour.

## Staff commands

`/admin` needs the Administrator permission by default and runs only in a server.

| Subcommand | What it does |
| --- | --- |
| `/admin props generate [count]` | Fetches processed prop pairs for the guild's sport from Khronos and posts them to the guild's prediction channel. `count` defaults to 10. |
| `/admin props pick sport:<NBA\|NFL> [game] [category] [player]` | Opens a picker over the full slate for the sport. `game` filters by team name, `category` by market key such as `player_points`, and `player` by name. Up to 25 pairs can be selected. A session expires 30 minutes after its last change. Pressing Post re-reads every selected price first: if a price moved or a prop is no longer quoted, Pluto updates or removes it and asks you to review and press Post again. If a price lookup itself fails, Pluto keeps the selection and stops the post. Otherwise it asks Khronos to post the selection to the current guild and reports how many were posted, skipped and failed. |
| `/admin props viewactive` | Lists props that have active predictions. |
