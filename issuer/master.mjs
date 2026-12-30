import { createHmac } from "node:crypto";
import { HDKey } from "@scure/bip32";
import { entropyToMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { getPublicKey } from "nostr-tools";

/**
 * The issuer's 12 words are the master. The words for the issuer's own Album are worked out from them by BIP-85, so one
 * piece of paper brings back both. It only goes one way: the Album's words say nothing about the master.
 */
export const ALBUM_PATH = "m/83696968'/39'/0'/12'/0'";

/** BIP-85: 12 English words from a BIP-32 root key. */
export function childWords(root) {
  const entropy = createHmac("sha512", "bip-entropy-from-k").update(root.derive(ALBUM_PATH).privateKey).digest();
  return entropyToMnemonic(Uint8Array.from(entropy.subarray(0, 16)), wordlist);
}
export function albumWords(master) {
  return childWords(HDKey.fromMasterSeed(mnemonicToSeedSync(master)));
}
/** The first card keys of the issuer's own Album (NIP-06, account n = card key n). Album can hold 200. */
export function albumKeys(master, count = 200) {
  const accounts = HDKey.fromMasterSeed(mnemonicToSeedSync(albumWords(master))).derive("m/44'/1237'");
  return new Set(Array.from({ length: count }, (_, n) => getPublicKey(accounts.derive("m/" + n + "'/0/0").privateKey)));
}
