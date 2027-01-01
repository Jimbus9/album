# Where Album lives

Album is a folder of plain files (`dist/`), so any web host can serve it. It has more than one home so that no single company can take it away.

| Home | Published by |
|---|---|
| **`https://cardalbum.app`**, the main address, on Cloudflare | `npm run publish:cloudflare`, from the owner's computer |
| A spare on GitHub Pages, `https://jimbus9.github.io/album/` | Every push to `main`, after the tests pass |
| Nostr, as an nsite ([NIP-5A](https://github.com/nostr-protocol/nips/blob/master/5A.md)) | `npm run publish:nostr`, from the owner's computer |

The domain is Album's own, so the same address can point at another host and nobody's Album moves. Cloudflare is also where the domain is registered, so losing that whole account would take the address too. The other homes are for that.

The Cloudflare and Nostr copies never pass through GitHub, so they still work without it. Both commands build Album afresh first.

## Setting up, once

- **Cloudflare:** `npx wrangler login`. The settings are in `wrangler.jsonc`.
- **Nostr:** install [nsyte](https://github.com/sandwichfarm/nsyte), then run `nsyte init` in this folder. Its settings stay in `.nsite/`, which git ignores. Use a key made only for publishing Album.

**Whoever holds a publishing key or login can change what people open**, and Album asks people for their recovery words. Guard both like the words themselves, and keep them off GitHub.

## What a second home does and doesn't do

- **Each address is a separate Album.** A browser keeps each site's data apart, so cards at one address don't appear at another. To move, save a backup file, open the other address, type the recovery words and load the backup.
- **A takedown doesn't empty a phone.** After one visit the whole app is kept on the phone. If the host starts answering with an error page, or not at all, the kept copy opens instead, with its cards. `tests/offline.test.mjs` checks this. Clearing the browser's data still removes it.
- **An nsite is opened through a gateway**, a website that fetches the files from Nostr. The files are signed, but the browser can't check that, so the gateway has to be trusted as any web host does.
- **Fingerprint unlock belongs to one address.** Set it up again after moving.

## Backing up the code

```
git bundle create album-YYYY-MM-DD.bundle --all
git bundle verify album-YYYY-MM-DD.bundle
```

One file with the whole history. `git clone album-YYYY-MM-DD.bundle album` brings it back. Keep it somewhere that isn't GitHub.
