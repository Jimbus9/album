# Giving cards

A tool for anyone who gives cards. It signs them and keeps the public log of every card given. It runs on your own computer, and the key never leaves it.

You need [Node.js](https://nodejs.org) 22 or later and a copy of this code. Run `npm install` once.

## Steps

```
npm run issue -- start  ~/my-cards     # once: the issuer's 12 words, a passcode and a name
npm run issue -- design ~/my-cards     # once per kind of card
npm run issue -- give   ~/my-cards     # each time you give one
npm run issue -- stamp  ~/my-cards     # a day after giving, to finish the date stamp
npm run issue -- status ~/my-cards     # check the folder
```

1. **Start.** The issuer's key comes from 12 words (NIP-06, account 0). Use words made only for this. The key is kept in the folder, locked with a passcode.
2. **Design.** Name the card and say how it's earned. The same name again makes a new version; cards already given keep the old one.
3. **Give.** The person opens Album, makes a card key for you and sends you that key (`npub1…`). Say what the card should say, and send them the link that comes out, privately. The tool shows you everything before it signs.
4. **Publish** everything in the folder's `public/` each time you give or withdraw a card, and after a stamp finishes.

Publish your issuer key (`npub1…`) where people already know you. That is how anyone tells your cards from a copycat's.

**Many people at once:** `npm run issue -- give ~/my-cards --card <handle> --list people.csv`, one person a line: their card key, a comma, then what the card says. If any line is wrong, none are signed.

**Withdrawing:** `npm run issue -- withdraw ~/my-cards`. The card stays on the log, and is added to the withdrawn list.

## The folder

| | |
|---|---|
| `private/` | The locked key, your designs, and every card given. The cards name their holders. **Never publish it.** |
| `public/issuing-log.json` | Every card given, without saying to whom |
| `public/withdrawn.json` | Cards withdrawn. Signed afresh each time you give a card |
| `public/cards.json` | The signed designs of cards given: `{ "format": "album-designs", "version": 1, "definitions": [ … ] }` |
| `public/index.html` | A page showing the cards and how many of each. It runs no scripts and loads nothing |

**Keep a copy of the whole folder**, somewhere as private as the original. The 12 words bring back the key but not the log. Album refuses a log that leaves out entries it has already seen, so if yours is lost, get the newest copy back from where you published it. Put it in a new folder's `public/`, with `withdrawn.json`, before running `start` with the same words.

## Dates

A card carries the time it was signed. If it marks something earlier, say so in its words ("Member since March 2026") and don't expect the card's own date to match.

Each log entry is stamped through [OpenTimestamps](https://opentimestamps.org), which proves it existed by a certain Bitcoin block. The tool sends only the entry's hash to public calendars, and when the stamp is ready it checks the block on a public explorer. `give` asks for the stamp; `stamp` finishes it some hours later. If the calendars can't be reached, the cards and log are still good: run `stamp` again.

## Rules for issuers

- A card carries no votes, money or permissions. Each app decides what a card means there.
- Accepting one is always optional.
- Use a separate key for each issuer, and never one that guards money.
- If you give a card to yourself, give it to the issuer's own key, so that Album can say it is self-certified.

## Not solved yet

There is no way to move an issuer to a new key if the old one is lost or stolen.
