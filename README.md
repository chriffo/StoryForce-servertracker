# +++ Tracker

Live status for a StoryForce game server in your Discord: a card listing who is on, and a
status emoji on the channel's name.

**[Add +++ Tracker to your Discord](https://discord.com/oauth2/authorize?client_id=1578169932225585242)**

## The card

```
🟢 Mos Eisley Nights
Online · mp/ctf3 · 3 of 32 players · 🔒 password
──────────────────────────────
The Cantina Job
Mos Eisley · Tatooine
Kira Vey, Tobin Ashe, Vess
──────────────────────────────
/connect 203.0.113.7:29070
```

Players show by character name, or in-game name if they have none. When the server stops, the
card turns red: *Offline · last seen 5 minutes ago on mp/ctf3*.

The channel name: 👥 players on · 🟢 online and empty · 🔴 offline

## Set up

1. **Game server.** In `storyforce_server.cfg`:

   ```
   set sf_tracker "1"
   set sf_trackerpass "<your pass>"
   ```

   Use 5 or more characters you use nowhere else: anyone with the pass can show your server's
   card.

2. **Channel.** Create one for the card, for example `#server-status`.
3. **Invite** +++ Tracker with the link above. It asks for no permissions.
4. **Permissions.** In the channel's **Edit Channel → Permissions**, add **+++ Tracker** and
   allow **View Channel** and **Send Messages**, plus **Manage Channel** for the status in the
   name (optional).
5. **Place the card.** With the game server running, run `/servertracker` in the channel with
   your pass. You need Manage Server and Manage Channels. If a permission is missing, the reply
   says which.

## Good to know

- **Timing.** The server reports every 90 seconds and on every join, leave, character or scene
  change; the card follows within seconds. It turns red 3½ minutes after the last report, or a
  minute after a shutdown. Map changes keep it green.
- **The channel name** changes at most once every 5 minutes (Discord's limit), so it can lag
  the card.
- **Replacing a card.** Run `/servertracker` again in the same channel. Up to 2 cards per game
  server, and 25 per Discord server.
- **Several servers on one pass?** Pick one with the `server` option.

## What it keeps

| What | How long |
|---|---|
| Each reporting server: address and port, a keyed hash of its pass, and its last report (name, map, player and character names, counts, scene) | 7 days after its last report, or 30 if a card follows it |
| Each card: where it is and what it last showed | Until the card or its channel is deleted |

[Privacy policy](https://storyforce.fyi/privacy)

## How it works

Servers with `sf_tracker 1` report to `api.storyforce.fyi`, where this Cloudflare Worker passes
each report on unchanged, keeps a cleaned copy in a Durable Object, and edits the cards when
something changes. This repository is its whole source.

## Licence

[0BSD](LICENSE): use it however you like.
