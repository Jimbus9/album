# The card format

Version 1. The code is `src/engine/protocol.ts`; it wins if this page and it ever differ.

## A card

A card is two events in Nostr's format (NIP-01), both signed by the same issuer key.

| | Definition: what the card is | Award: who it was given to |
|---|---|---|
| Kind | `30110` | `8110` |
| Tags | `["d", <handle>]` | `["p", <holder's card key>]`, `["def", <definition's id>]` |
| Content (JSON) | `v: 1`, `title` (80), `description` (600), `category`, `issuerName` (60), `collection` (60), `criteria` (1,200), `criteriaVersion` (80); optional `group` (60), `track` (60), `stage` (1 to 99), `artHash` | `v: 1`, `claim` (600); optional `evidence`, `expiresAt` (seconds) |

Numbers in brackets are the most characters allowed. The handle can be up to 64. `artHash` and `evidence` are SHA-256 hashes: the artwork and the evidence don't travel with the card.

- `category` is `credential` (says something about its holder) or `collectible` (is only owned).
- A card's id is its award's id. What makes two cards the same kind of card is the issuer key plus the definition's id, never the title or the handle.
- `issuerName` is only what the issuer calls itself. Always show the issuer's key too.
- Changing a definition makes a new one. Cards already given keep the definition they were given with.

## The files

| File | JSON |
|---|---|
| Card | `{ "format": "album-card", "version": 1, "definition": …, "award": … }` |
| Several cards | `{ "format": "album-card-bundle", "version": 1, "cards": [{ "definition": …, "award": … }] }` |
| Withdrawn cards | `{ "format": "album-revocations", "version": 1, "list": … }` |
| Proof of holding | `{ "format": "album-holder-proof", "version": 1, "proof": … }` |

- The withdrawn list is one event, kind `30111`, tag `["d", "revoked"]`, content `{ "v": 1, "revoked": [<award ids>] }`. It is always the whole list; a newer one replaces an older one.
- A proof is one event, kind `22110`, signed by the holder's card key. See [proving.md](proving.md).

The `format` names are outside the signatures. The kinds, tags and content are inside them.

## What is refused

- Either signature doesn't match, the two events have different issuers, or the award names another definition.
- Text with control, direction-changing or invisible characters, which can disguise a name. Emoji are fine.
- **A credential whose issuer key and holder key are the same.** This can't catch an issuer who gives a card to a second key of their own. Issuers must not do that: a credential is signed by someone other than its holder.
- A card file over 64,000 characters, or an event whose content is over 6,000.

## What a valid card doesn't prove

It proves who issued the card and which key it was given to. It doesn't prove that what the card says is true.
