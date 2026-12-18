# Internal user lookup route

Pluto exposes an API-key-authenticated route for trusted internal services to
turn Discord user ids into display names for a guild the bot is in:

```http
POST /internal/users/lookup
X-API-Key: <service-api-key>
Content-Type: application/json

{ "guild_id": "<discord-snowflake>", "user_ids": ["<discord-snowflake>", "..."] }
```

`user_ids` holds 1 to 100 Discord snowflakes. Pluto removes duplicates before it
looks anything up. More than 100 entries, an empty list, or an id that is not a
snowflake returns `400` with `{"error":"invalid_request"}`.

A successful response is `200`:

```json
{
  "users": [
    {
      "id": "<snowflake>",
      "username": "example",
      "global_name": "Example Name",
      "avatar_url": "https://cdn.discordapp.com/...",
      "in_guild": true
    }
  ],
  "misses": ["<snowflake>"]
}
```

- `users` and `misses` keep the request order. Nothing beyond these five user
  fields is ever returned: no nickname, email, roles or presence.
- `global_name` is `null` when the user has not set one. `avatar_url` falls back
  to Discord's default avatar.
- **Only current members of `guild_id` come back in `users`.** Pluto asks
  Discord for the whole batch in one gateway member request, so a user who left
  is not reported from a stale cache. Anyone that request does not answer for —
  a non-member, or an id Discord does not know — is listed in `misses`. Pluto
  never fetches a profile outside the guild, so a non-member's display name
  cannot leave through this route.
- `in_guild` is therefore always `true` on every returned user. It stays in the
  payload so existing callers keep a stable shape.
- A caller that needs a non-member's profile must ask for it some other way;
  this route will not widen to serve one. A left member's id shows up in
  `misses` instead. This closes a real read: staff who resolve any id through
  this route no longer get a profile for someone who has left the guild.

If the bot is not in `guild_id`, the route returns `404` with
`{"error":"guild_not_found","message":"The bot is not in this guild"}`.

Missing or invalid service credentials return `401`. If the Discord client has
not finished logging in, Discord fails a lookup, or the ten-second deadline is
reached, Pluto returns `503` with `{"error":"user_lookup_unavailable"}` and no
partial result.

## Rate limit

A caller address may make 60 lookups in a fixed one-minute window. The window
opens on the first request and is counted per caller address as this server
sees it; there is no proxy in front, so one upstream service shares one
counter. Past the limit the route returns `429` with
`{"error":"rate_limited"}` and a `Retry-After` header in seconds. The counter
is kept in Redis; if Redis cannot be reached the limit fails open and the
request runs, because the API key has already authenticated it. A caller that
gets a `429` should treat that lookup as unresolved and retry after the window
rather than as an authentication failure.

The moderation route is deliberately not limited: its answers feed dashboard
authorization and a caller that fails closed on any error would refuse staff
permissions over a throughput limit.

The route uses no privileged gateway intent: Discord allows a `user_ids` member
request without `GUILD_MEMBERS`.
