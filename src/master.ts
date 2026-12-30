import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { HDKey } from "@scure/bip32";
import { entropyToMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { getPublicKey } from "nostr-tools";

/**
 * One master set of 12 words, which signs nothing itself. Two more sets are worked out from it by BIP-85: one for the
 * person's Album and one for giving cards. Neither set says anything about the other or about the master, so the master
 * can stay on paper and each role keeps only its own.
 */
const ALBUM = 0;
const GIVING = 1;

/** BIP-85: 12 English words, number `index`, from a BIP-32 root key. */
export function childWords(root: HDKey, index: number): string {
  const key = root.derive("m/83696968'/39'/0'/12'/" + index + "'").privateKey;
  if (!key) throw new Error("Couldn't work out the words.");
  return entropyToMnemonic(hmac(sha512, new TextEncoder().encode("bip-entropy-from-k"), key).slice(0, 16), wordlist);
}
const rootOf = (words: string) => HDKey.fromMasterSeed(mnemonicToSeedSync(words));
/** The words the person's Album runs on. */
export const albumWords = (master: string) => childWords(rootOf(master), ALBUM);
/** The words the person's signing key comes from, when they give cards. */
export const givingWords = (master: string) => childWords(rootOf(master), GIVING);

/** The first card keys of an Album, from its own words (NIP-06, account n = card key n). An Album holds up to 200. */
export function albumKeys(words: string, count = 200): string[] {
  const accounts = rootOf(words).derive("m/44'/1237'");
  return Array.from({ length: count }, (_, n) => {
    const key = accounts.derive("m/" + n + "'/0/0").privateKey;
    if (!key) throw new Error("Couldn't work out the keys.");
    return getPublicKey(key);
  });
}
