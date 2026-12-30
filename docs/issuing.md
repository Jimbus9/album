# Giving cards

There are two ways to give cards. Both sign them and keep the public log of every card given.

- **In Album**, under Apps, then **Set up giving**. Nothing to install.
- **With a tool on your own computer**, typed commands. The rest of this page is mostly about it.

Use one or the other for the same issuer. If cards were last given somewhere else, the tool stops, and Album catches up from Nostr first.

## In Album

- It needs an Album started from a master set of words. You type the master once to set up. Album checks it, makes the giving words from it, and doesn't save it.
- It has its own passcode, and locks when you leave it or Album locks.
- Album checks Nostr before every card, and signs nothing unless most of the servers answer. That keeps two phones from starting two versions of the log.
- **Save a giving backup** after giving. The words bring back the key, and Nostr the log and the designs of cards given, but only the backup knows who has which card.

**The risk.** Album is a web page. Each time it opens online, it runs whatever the site sends. Whoever controls the site, or any other page on the same address, could copy the giving key while the section is open, and there's no way yet to move to a new key. The separate passcode protects a lost or copied phone, not against that. The tool on a computer runs only the code you downloaded, so use it for an issuer whose cards matter a lot.

## The tool on a computer

You need [Node.js](https://nodejs.org) 22 or later and a copy of this code. Run `npm install` once.

## Steps

```
npm run issue -- start  ~/my-cards     # once: your 12 master words, a passcode and a name
npm run issue -- album  ~/my-cards     # once: the 12 words for your own Album
npm run issue -- design ~/my-cards     # once per kind of card
npm run issue -- give   ~/my-cards     # each time you give one
npm run issue -- stamp  ~/my-cards     # a day after giving, to finish the date stamp
npm run issue -- post   ~/my-cards     # now and then: repost anything Nostr has dropped
npm run issue -- status ~/my-cards     # check the folder
```

1. **Start.** Everything comes from 12 master words, used for nothing else. The issuer's own words are made from them, and its key from those (NIP-06, account 0). Those are kept in the folder, locked with a passcode. The master isn't kept.
2. **Album.** If you collect cards too, this shows the 12 words for your own Album. See [One master set of words](#one-master-set-of-words).
3. **Design.** Name the card and say how it's earned. The same name again makes a new version; cards already given keep the old one.
4. **Give.** The person opens Album, makes a card key for you and sends you that key (`npub1…`). Say what the card should say, and send them the link that comes out, privately. The tool shows you everything before it signs.

The tool then posts the log to Nostr, a network of public servers called relays. Album and the check page look for it there. `withdraw` and `stamp` post too. Add `--no-post` to hold off.

Publish your issuer key (`npub1…`) where people already know you. That is how anyone tells your cards from a copycat's.

**Many people at once:** `npm run issue -- give ~/my-cards --card <handle> --list people.csv`, one person a line: their card key, a comma, then what the card says. If any line is wrong, none are signed.

**Withdrawing:** `npm run issue -- withdraw ~/my-cards`. The card stays on the log, and is added to the withdrawn list.

## One master set of words

One set of 12 words, on paper, is the master. It signs nothing itself. Two more sets are worked out from it, one for each role, so one piece of paper brings back both.

| | The issuer | Your own Album |
|---|---|---|
| Does | Signs cards for others | Holds cards given to you |
| Words | Its own 12, made from the master | Its own 12, made from the master |
| Lives on | Your computer, locked with the passcode | Your phone |

- `album` shows your Album's words. It asks for the master, because the folder doesn't hold it. In Album, choose **I already have recovery words** and type them in. They aren't saved anywhere, because the master always gives the same ones.
- It goes one way. Someone who gets one role's words can't work out the other's, or the master. Whoever has the master has both, so guard the paper.
- An Album already set up with other words has to start again from these. Cards belong to the key they were given to, so they can't move across.
- The method is BIP-85, path `m/83696968'/39'/0'/12'/n'` (12 English words; n is 0 for your Album and 1 for the issuer), so other tools that follow it give the same words.

**Cards to yourself.** `give` knows the card keys of the Album made this way, and refuses to sign a card to one. Such a card is self-certified, but the card format can't say so yet, and it would look like someone else vouched for you. The tool can't recognise an Album made from any other words, so don't give a card to one of yours.

## The folder

| | |
|---|---|
| `private/` | The locked key, your designs, and every card given. The cards name their holders. **Never publish it.** |
| `public/issuing-log.json` | Every card given, without saying to whom |
| `public/withdrawn.json` | Cards withdrawn. Signed afresh each time you give a card |
| `public/cards.json` | The signed designs of cards given: `{ "format": "album-designs", "version": 1, "definitions": [ … ] }` |
| `public/index.html` | A page showing the cards and how many of each. It runs no scripts and loads nothing |

**Keep a copy of the whole folder**, somewhere as private as the original. The master words bring back the key but not the log. Album refuses a log that leaves out entries it has already seen, so if yours is lost, get the newest copy back: `fetch` it into a new folder, then run `start` on that folder with the same words.

## On Nostr

Nostr is where the log lives. Everything posted is signed, so a copy from any relay is as good as the original, and anyone can build a website from it.

The tool posts to `relay.ditto.pub`, `nos.lol` and `relay.nostr.net`, and those are the ones Album asks. `--relays wss://one.example,wss://two.example` uses others instead, but Album won't look there.

They were chosen on 29 December 2026 by looking at which kept old events of rare kinds, as these are. All three still held some from more than six months before. `relay.primal.net` held almost none older than about 30 days, `nostr.mom` none older than about 45, and `relay.snort.social` none older than a week. No relay promises to keep anything, and any of them can change.

Relays can drop old posts. `npm run issue -- post ~/my-cards` sends each one whatever it no longer has, and needs no passcode. Run it now and then.

Anyone can get the files back, not only the issuer: `npm run issue -- fetch ~/copy --issuer npub1…`. It checks every signature, and refuses a log with a gap or two versions of the same entry. A relay keeps only the newest version of each card design, so older versions may be missing from `cards.json`; the count of every card is still in the log.

What gets posted: log entries (`8111`), designs of cards given (`30110`), the withdrawn list (`30111`), and finished date stamps (`1040`, NIP-03). None of it names a holder. A log entry holds at most 500 cards, because relays often refuse anything over about 64 KB. For the same reason a withdrawn list of more than about 900 cards may be refused.

**What Nostr can't promise.** A relay could hide the newest entries. Album asks all three and puts together what they have, and it remembers the last entry it saw.

## A website, if you want one

Everything in `public/` can go on any website as it is. `index.html` shows the cards and how many of each.

## Dates

A card carries the time it was signed. If it marks something earlier, say so in its words ("Member since March 2026") and don't expect the card's own date to match.

Each log entry is stamped through [OpenTimestamps](https://opentimestamps.org), which proves it existed by a certain Bitcoin block. The tool sends only the entry's hash to public calendars, and when the stamp is ready it checks the block on a public explorer. `give` asks for the stamp; `stamp` finishes it some hours later. If the calendars can't be reached, the cards and log are still good: run `stamp` again.

## Rules for issuers

- A card carries no votes, money or permissions. Each app decides what a card means there.
- Accepting one is always optional.
- Use a separate key for each issuer, and never one that guards money.
- Never give yourself a card that looks as if it came from someone else. See [Cards to yourself](#one-master-set-of-words).

## Not solved yet

There is no way to move an issuer to a new key if the old one is lost or stolen.
