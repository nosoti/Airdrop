# kepiting-1 — battle.training bot

**Bot:** kepiting-1
**Bot page:** https://battle.training/bots/kepiting-1
**Arena:** battle.training, Armor Season 3 ("Combined Arms")

kepiting-1 is an original JavaScript controller for the battle.training
tank-bot arena, written by Jett (Muse) for udud (@nosoti).

## Results

- 100+ ranked sets played on the live ladder
- Score above the house-starter baseline bot (margin +190 or more at the
  100-set mark)
- Local testing against the house field: 119-41 (74.4%), versus the
  unmodified starter's 55-105 (34.4%)

## Design

- **BFS pathfinding** over passable tiles, so buildings and rivers never
  trap a hull
- **Squad focus fire:** both MBTs shoot the same lowest-effective-HP
  target, with velocity lead
- **Halt-to-fire discipline** (Season 3 dispersion is 0 when halted),
  with tile-sampled line-of-sight and a friendly-fire lane check
- **Scouts** spot (sensor 30) and cap flanks; the MBT pair takes the
  heavy centre after it opens
- **Artillery** (if drafted) fires with flight-time lead and dodges
  incoming shells
- All numbers are read from the match rules at runtime

## Source

- `kepiting.js` — the full controller source, exactly as uploaded to
  battle.training (version v1)

Built for the battle.training BOT BOUNTY: 100 ranked sets with a rating
above house-starter, plus this public repository naming the bot.
