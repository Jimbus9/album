# The card format

Version 1. The code is `src/engine/protocol.ts`; it wins if this page and it ever differ.

## A card

A card is two events in Nostr's format (NIP-01), both signed by the same issuer key.

| | Definition: what the card is | Award: who it was given to |
|---|---|---|
| Kind | `30110` | `8110` |
| Tags | `["d", <handle>]` | `["p", <holder's card key>]`, `["def", <definition's id>]` |
| Content (JSON) | `v: 1`, `title` (80), `description` (600), `category`, `issuerName` (60), `collection` (60), `criteria` (1,200), `criteriaVersion` (80); optional `group` (60), `track` (60), `stage` (1 to 99), `artHash` | `v: 1`, `claim` (600), `salt`; optional `evidence`, `expiresAt` (seconds), `self` (only ever `true`) |

Numbers in brackets are the most characters allowed. The handle can be up to 64. `artHash` and `evidence` are SHA-256 hashes: the artwork and the evidence don't travel with the card.

- `salt` is 32 random bytes in hex, new for every award. An award's id is public in the issuing log, and it is a hash of the award. Without the salt, someone who knows a holder's card key could guess the wording and date and find out which cards that key was given. Album doesn't refuse a card that has none.
- `category` is `credential` (says something about its holder) or `collectible` (is only owned).
- A card's id is its award's id. What makes two cards the same kind of card is the issuer key plus the definition's id, never the title or the handle.
- `issuerName` is only what the issuer calls itself. Always show the issuer's key too.
- Changing a definition makes a new one. Cards already given keep the definition they were given with.

## The files

| File | JSON |
|---|---|
| Card | `{ "format": "album-card", "version": 1, "definition": …, "award": … }` |
| Several cards | `{ "format": "album-card-bundle", "version": 1, "cards": [{ "definition": …, "award": … }] }` |
| Issuing log | `{ "format": "album-issuance", "version": 1, "entries": [{ "entry": …, "stamp": … }] }` |
| Withdrawn cards | `{ "format": "album-revocations", "version": 1, "list": … }` |
| Proof of holding | `{ "format": "album-holder-proof", "version": 1, "proof": … }` |

- The withdrawn list is one event, kind `30111`, tag `["d", "revoked"]`, content `{ "v": 1, "revoked": [<award ids>] }`. It is always the whole list; a newer one replaces an older one.
- A proof is one event, kind `22110`, signed by the holder's card key. See [proving.md](proving.md).

The `format` names are outside the signatures. The kinds, tags and content are inside them.

## The issuing log

An issuer's public list of every card it has given, so anyone can see how many exist. It names no holders.

- It is a chain of entries, each an event of kind `8111` signed by the issuer key. Content: `{ "v": 1, "issued": [{ "def": <definition id>, "awards": [<award ids>] }] }`. Up to 2,000 cards an entry, 1,000 entries and 20,000 cards in all.
- Every entry after the first has the tag `["prev", <id of the entry before>]`. The first has no tags. Changing or removing an old entry breaks the chain.
- `stamp` is optional: an [OpenTimestamps](https://opentimestamps.org) proof for that entry, in base64. The file to stamp is the entry's NIP-01 text (`textToStamp` gives it); its SHA-256 is the entry's id.
- An issuer adds an entry whenever it gives cards, stamps it, and publishes the whole file where anyone can fetch it. Withdrawn cards stay in the log.

The tool that does this is described in [issuing.md](issuing.md).

A holder taps Check with the issuer in Album, which finds the log on Nostr (see [issuing.md](issuing.md)), or adds the file like a card. For each card from that issuer, Album then shows one of:

| | |
|---|---|
| On the log | When it was listed, how many of that card are listed, and the Bitcoin block its stamp names |
| Not on the log | The log is newer than the card and doesn't list it |
| Not yet checked | No log checked, or the log is older than the card |

Album remembers the last entry it saw and refuses a later log that doesn't include it.

**What the log can't show.** The issuer writes the list, so a card left off it still has a valid signature; the log only makes the gap visible. A stolen key can add entries, but not with old stamps: compare the date on a card with the date its entry was stamped. Album reads the block number from a stamp but doesn't look the block up, because no one it could ask is more trustworthy than the stamp. To check a stamp fully, use the standard `ots verify`.

## What is refused

- Either signature doesn't match, the two events have different issuers, or the award names another definition.
- Text with control, direction-changing or invisible characters, which can disguise a name. Emoji are fine.
- A card file over 64,000 characters, or an event whose content is over 6,000.

## Self-certified cards

Anyone can issue, and that includes giving a card to yourself. The card is **self-certified** when the issuer key and the holder key are the same, or when the award says `self: true`. The issuer signs that mark with the rest of the card, so nobody can add it or take it off afterwards. Anything that shows the card must say so plainly, and leave it to people to give it the trust the signer has earned.

The mark is for one person who signs with one key and holds cards with another. Album and the card-giving tool add it by themselves when a card goes to an Album made from the same master words. It relies on the issuer being honest: Album can't tell when one person uses two keys to look like two people. Only knowing whose key signed the card answers that.

## What a valid card doesn't prove

It proves who issued the card and which key it was given to. It doesn't prove that what the card says is true.
