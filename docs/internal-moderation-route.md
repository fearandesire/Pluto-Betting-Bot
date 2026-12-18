# Internal moderation route

Pluto exposes an API-key-authenticated route for trusted internal services to
resolve a Discord user's moderator permissions in configured guilds:

```http
GET /internal/moderation/guilds?user_id=<discord-snowflake>
X-API-Key: <service-api-key>
```

A successful response contains the requested `user_id`, the configured guilds
where the user is the owner or has `ADMINISTRATOR`, `MANAGE_GUILD`,
`KICK_MEMBERS` or `BAN_MEMBERS`, and an ISO `checked_at` timestamp. Each guild
lists every one of those permissions the user holds, plus `OWNER` for the guild
owner. Owners and Administrators hold all four. Unknown users and users with none
of them receive an empty `guilds` array.

Missing or invalid user IDs return `400`. Missing or invalid service
credentials return `401`. Each client IP may make 60 requests per minute; past
that the route returns `429` with `{"error":"rate_limited"}` and a `Retry-After`
header. A configured guild the bot is no longer in is skipped
and logged as `moderation.lookup.guild_missing`; it grants nothing. If the
Discord client has not finished logging in, or a guild the bot is in cannot be
checked (including when the five-second lookup deadline is reached), Pluto
returns `503` with `{"error":"moderation_lookup_unavailable"}` and no partial
result.
