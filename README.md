# Album

A plain wallet for signed cards. Cards stay on your phone. Album contacts other servers only when you tap Check with the issuer, which asks public Nostr servers for that issuer's log and withdrawn list.

Cards are issuer-signed Nostr-format events. The format is written down in [docs/card-format.md](docs/card-format.md). The card engine in `src/engine/` began in Grimoire OS; this copy is now the original.

## What works

- Add a card by file, pasted text, card link (`#card=` carries the whole card; nothing is fetched), or QR code where the browser supports it.
- **Issuing logs.** An issuer can publish a stamped, unchangeable list of every card it has given, without naming holders. Tap Check with the issuer, or add the file like a card, and Album shows whether your cards are on it and how many exist.
- Every card's signature is checked each time it is shown.
- Cards from an issuer you haven't trusted, or given to a key that isn't yours, wait until you decide.
- Decks by issuer; card front and back; withdrawn-card lists.
- **Master words.** On first open Album makes 12 words (or takes yours) for paper, and never saves them. It keeps a second 12, made from them by BIP-85. Every card key comes from those by NIP-06 (card key n = account n), so the paper alone brings every key back. Setting up works offline.
- **Giving cards.** A separate section with its own words from the same master, its own passcode and its own backup. See [docs/issuing.md](docs/issuing.md).
- **After a restore**, a card arriving for one of those keys is recognised and its key re-made.
- **The Crowdlock app's word practices.** The paper copy is checked every word, one at a time, with suggestions from the standard word list (never from the words). Boxes that take words turn off autocomplete, autocorrect and spellcheck. Words show only while being made and, after that, behind an unlock. A web app can't block screenshots the way the Crowdlock app does, so those screens say so.
- **Fingerprint or face.** Optional, through a passkey and the WebAuthn PRF extension. The vault's data key is wrapped twice: by the passcode and by the passkey; either opens it. On Android, Google Password Manager keeps the passkey and may sync it to the person's other devices; the app says so.
- **Passcode.** The cards, keys and words are stored encrypted with it (PBKDF2-SHA256, 600,000 rounds, then AES-256-GCM, from the browser's WebCrypto). Album locks after five minutes out of sight. Forgot the passcode: start again from the words.
- One card key per issuer, so issuers can't link your cards.
- Backup file of every card, encrypted with a key from the recovery words: only the words open it.
- Example cards to try it.

- **The bridge for other apps.** An app sends the person to Album with `#ask=` and the cards it wants; Album shows who is asking and where the answer goes; on yes it sends them back with `#album-answer=`. No server. Allowances are kept per app name and site, and can be stopped under Apps. Rules: [docs/bridge.md](docs/bridge.md). Helper to copy into an app: [client/album-ask.mjs](client/album-ask.mjs).
- **Proving a card to anyone.** A checker opens `check.html` (no Album needed), which gives out a fresh challenge as a QR code or link. The holder's Album, on their yes, signs it with the key the card was given to and gives them a proof to send back. The check page verifies both signatures (the issuer's on the card, the holder's on the challenge), optionally against an issuer key the checker gives, within 10 minutes, once. Rules: [docs/proving.md](docs/proving.md).

- **A tool for giving cards.** `npm run issue` makes signed cards, the public log of every card given, the withdrawn list and a page that shows them, and posts them to Nostr. It runs on the issuer's own computer. How: [docs/issuing.md](docs/issuing.md).

- **More than one home.** Album can be published to Cloudflare and Nostr as well as GitHub, and a phone that has opened it keeps working if the site is taken down. How: [docs/homes.md](docs/homes.md).

## Not yet

- Keys made before the recovery words existed (earlier builds) can't be recovered from the words.
- Fingerprint unlock is tested with Chrome's virtual authenticator, not yet on a real phone.
- Empty slots for cards not yet earned need a public catalogue from the issuer. Not built.
- Showing or hiding who issued a card isn't in the engine yet.

## Run

```
npm install
npm test
npm run build     # static site in dist/, with a service worker for offline use
```
