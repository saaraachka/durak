# Durak (Дурак)

The Russian card game for playing in person. One shared screen is the **table** (a TV, an iPad AirPlayed to a TV, or a laptop), and everyone holds their cards on their own **phone**. It is a fully static site: plain HTML, CSS and JavaScript with no build step, no backend you run, and no accounts. It shares its networking layer with [Tile Rummy](https://github.com/saaraachka/rummikub), so joining, reconnecting and sound work the same way in both games.

## How a game goes

1. Open `/table/` on the TV screen. It shows a 4-letter room code and a QR code.
2. Everyone scans the QR code (or opens `/play/` and types the code) and enters a name. Short on people? Tap **＋ Add bot**.
3. Pick the rules in the lobby:
   - **Perevodnoy** on or off. Off plays classic *podkidnoy* (throw-in) durak; on lets the defender transfer the attack (see below).
   - **Deck**: 36 cards (6 to ace, the classic deck) or the full 52 (2 to ace).
   - **Timer**: off, 15 seconds, 30 seconds or 1 minute.
4. Tap **Start game**. The player holding the lowest trump leads, and the TV says so ("Sam leads · lowest trump 7♥"). This happens fresh every game.
5. Play on the phones. When you have to lead or defend, your phone flashes, vibrates and plays a sound. Nothing happens on its own: every bout waits until the players choose (unless you turned the timer on).
6. The last player still holding cards is the durak. The TV shows the order everyone got out in and a running tally of who has been the durak, then **Deal again** or **Back to lobby**.

### What the TV shows

- **Bottom:** the player attacking right now.
- **Top:** the player they are attacking.
- **Right side:** everyone else, in seating order, with how many cards they hold and whether they are done.
- **Middle:** the attack cards with each defending card laid across them, the deck with the trump card turned sideways under it, the trump suit, and the discard pile ("bito").

Whoever the game is waiting on is outlined in yellow, and the status line names them. When a bout ends, its cards stay on the table for a couple of seconds with the result ("Bito" or "Ana takes 3") before the next bout starts. The TV never shows anyone's hand, only how many cards each player has.

### On your phone

- At the top, a strip shows **who is attacking → who is defending**, with "You" boxed when it's you, plus everyone else and whether they've tapped Done.
- Your hand sits at the bottom. Trumps have a **small gold star** in the corner and nothing else. **Sort by rank / Sort by suit** switches the order; trumps always go at the right end.
- The game gives one hint only: **cards you could throw in right now lift up with a green edge.** Everything else is your call, and a move that breaks the rules is refused with a short reason.
- **Attacking:** tap a card, then **Play** (or tap the same card again).
- **Throwing in:** once the attack has started, anyone who isn't defending can add a card whose rank is already on the table. Tap it, then **Throw in**.
- **Defending:** tap a card, then tap the attack card on the table you want to beat (every uncovered card gets a dashed outline; whether your card actually beats it is up to you). With only one uncovered card, a **Beat** button does the same.
- **Transfer** (perevodnoy only): while nothing is beaten yet, pick a card and tap **Transfer → name**. It only works with a card of the same rank as the attack.
- **Take:** gives up the bout and picks up every card on the table. It needs two taps so you don't take by accident.
- **Done (bito):** when everything is covered (or the defender is taking), every attacker taps Done, even with nothing to add. The bout only ends once everyone has.

## Rules as implemented

- **Dealing.** Six cards each. The next card is turned face up as the trump and slid under the deck, so it is the last card anyone draws. With six players and the 36-card deck every card is dealt; then the last card dealt sets the trump and stays in that player's hand.
- **First lead.** Whoever holds the lowest trump leads. If nobody holds a trump at all, whoever holds the lowest card leads.
- **Attacking.** The attacker leads any card. After that, every player except the defender may throw in cards whose rank already appears on the table (attack or defense cards).
- **Limits.** At most 6 attack cards per bout, and never more than the defender held at the start of the bout. While the defender is still defending, there can never be more uncovered cards than the defender has left.
- **Beating.** A higher card of the same suit, or any trump against a non-trump. A trump can only be beaten by a higher trump.
- **Bito.** Once every attack card is covered and every attacker has tapped Done, the cards go to the discard pile and the defender attacks next.
- **Taking.** The defender picks up every card on the table and skips their attack; the player after them attacks next. After the defender says Take, the attackers may still add extra cards (within the limits), and the pickup happens once they've all tapped Done.
- **Transfer (perevodnoy).** Before beating anything, the defender can add a card of the same rank as the attack cards (all attack cards must share that rank). The attack then passes to the next player, who becomes the defender; the old defender becomes the attacker. The new defender must hold at least as many cards as there would be on the table. Transfers can chain around the table.
- **Drawing.** After each bout, players refill to six: the main attacker first, then the other players clockwise, and the defender last.
- **Getting out.** Once the deck is empty, anyone with no cards is out (safe). The last player holding cards is the durak. If the last players run out on the same bout, it's a draw.
- **Timer.** The clock covers whoever the game is waiting on and restarts with every move. If it runs out: a leader plays their lowest card, a defender takes, and attackers who haven't acted count as done.
- **Disconnected players.** If the game is waiting only on players whose phones have dropped off (a locked phone counts), a 2-minute clock starts even with the timer off, so the game can't stall forever. The seat and hand are kept; reopening the join link on the same phone puts them straight back in.

Not included (yet): showing a trump to transfer without playing it, the "first bout is limited to 5 cards" house rule, and the misdeal rule for a hand of five cards of one suit.

## Deploying to GitHub Pages

The repository root is the site, so there is nothing to build.

1. Push this repository to GitHub.
2. Open the repository's **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to "Deploy from a branch", choose `main` and the `/ (root)` folder, and save.
4. After a minute the site is live at `https://<your-username>.github.io/durak/`. The table is at `…/table/` and phones join at `…/play/` (the QR code links there with the room code filled in).

## Testing locally

```sh
npm test            # rules engine, plus 400 simulated all-bot games (card counts, legality, every game ends)
npm run serve       # static server on http://localhost:8080
```

- **One-page test bench:** open `http://localhost:8080/dev.html`. It shows the table and 2–6 phones side by side, already joined, talking over `BroadcastChannel` instead of the internet.
- **Watch mode:** `http://localhost:8080/table/?bots=4` plays an all-bot game on the table (add `&transfer=1` for perevodnoy, `&deck=52` for the full deck).
- **Separate tabs as phones:** table at `/table/?net=local`, phones at `/play/?net=local&room=CODE&slot=1`, `slot=2`, and so on.
- **Real phones on your Wi-Fi:** `npm run serve` prints your LAN address; open the table there and scan the QR code.
- Table URL flags: `fresh=1` ignores the saved game, `code=ABCD` asks for a specific room code. On any page, `relay=1` forces traffic through TURN.

If phones can't connect on some networks (guest Wi-Fi, office networks), see the STUN/TURN notes in `js/config.js`; the setup is identical to Tile Rummy's.

## How it works

```
index.html            landing page
table/  play/         the two entry points (TV and phone)
dev.html              offline test bench
js/config.js          app id, WebRTC STUN/TURN servers, sound manifest
js/game/cards.js      card ids, decks, shuffle, "does this beat that"   (pure)
js/game/engine.js     rules and state machine: deal, attack, defend,
                      transfer, take, draw, game over, timeouts         (pure)
js/bot/bot.js         heuristic bot                                      (pure)
js/audio/cues.js      which sound or vibration goes with which event     (pure)
js/table/main.js      host: room, clock, bots, TV rendering
js/play/main.js       phone: hand, table, action buttons
js/net/               room layer and transports (shared with Tile Rummy)
js/audio/ js/ui/      sound player, haptics, card markup
vendor/               PeerJS 1.5.5 and qrcode-generator 2.0.4 (both MIT)
```

The table is the only source of truth. It keeps the full game state, runs every move through `act()` in the engine, and sends each phone a view with the public state, that phone's own hand, and the moves it's allowed to make. Phones never see each other's cards. The table saves the game to `localStorage`, so reloading the TV mid-game picks up where it left off.

Sounds are short samples in `/sounds` (shared with Tile Rummy); any missing file falls back to a synthesized placeholder. Swap in your own by editing the `SOUNDS` list in `js/config.js`.
