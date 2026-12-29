import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { emptyHolder, type HolderState } from "./engine/schema";
import { packCard } from "./engine/protocol";
import { acceptCard, decks, importFile, removeCard, untrustIssuer, viewCards, type CardView, type ImportOutcome } from "./engine/holder";
import { revokePlug } from "./engine/plug";
import { NoStorage, askToKeepStorage, loadStored, saveEnvelope } from "./store";
import { withExampleCards } from "./examples";
import { fetchCopy } from "./relays";
import { LINK_MARK, cardLink, unwrapInput } from "./links";
import { CardFace, Icon, formatDate, issuerColour, npub, shortNpub } from "./ui";
import { addPasskey, deriveKey, lockVault, makeBackup, makeKey, passcodeOpens, readBackup, recoverKeysFor, removePasskey, unlockWithPasskey, type Stored, type Unlocked, type Vault } from "./vault";
import { LockedScreen, NoScreenshotsNote, SetupScreen } from "./setup";
import { makePasskey, passkeysPossible, usePasskey } from "./passkey";
import { ASK_MARK, allow, alreadyAllowed, answerAddress, answerFor, declined, parseAsk, type ParsedAsk } from "./bridge";
import type { PlugCard } from "./engine/plug";
import { PROVE_MARK, checkCode, makeProof, parseRequest, proofLink, proofText, type ProveRequest } from "./prove";

type Screen = { name: "album" } | { name: "card"; id: string } | { name: "add" } | { name: "check" } | { name: "apps" };
type Phase = { kind: "loading" } | { kind: "error" } | { kind: "setup"; carry: HolderState } | { kind: "locked"; envelope: Stored } | { kind: "open" };
const nowIso = () => new Date().toISOString();
/** Album locks itself when it has been out of sight this long. */
const LOCK_AFTER_MS = 5 * 60 * 1000;

export default function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [unlocked, setUnlocked] = useState<Unlocked | null>(null);
  const [noStorage, setNoStorage] = useState(false);
  const [screen, setScreen] = useState<Screen>({ name: "album" });
  const [notice, setNotice] = useState<string | null>(null);
  const pendingLink = useRef<string | null>(null);
  const [ask, setAsk] = useState<ParsedAsk | null>(null);
  const [prove, setProve] = useState<ProveRequest | "bad" | null>(null);
  const [linkTick, setLinkTick] = useState(0);
  const latest = useRef<Unlocked | null>(null);
  const envelope = useRef<Stored | null>(null);

  useEffect(() => {
    // A link can arrive when Album opens, or while it's already open (an installed app gets only the new #part).
    const readHash = () => {
      const hash = location.hash;
      if (!hash.startsWith(PROVE_MARK) && !hash.startsWith(ASK_MARK) && !hash.startsWith(LINK_MARK)) return;
      history.replaceState(null, "", location.pathname + location.search);
      if (hash.startsWith(PROVE_MARK)) setProve(parseRequest(hash) ?? "bad");
      else if (hash.startsWith(ASK_MARK)) setAsk(parseAsk(hash));
      else {
        pendingLink.current = location.href.split("#")[0] + hash;
        setLinkTick((n) => n + 1);
      }
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    loadStored()
      .then((stored) => {
        if (stored.kind === "vault") {
          envelope.current = stored.envelope;
          setPhase({ kind: "locked", envelope: stored.envelope });
        } else setPhase({ kind: "setup", carry: stored.kind === "legacy" ? stored.holder : emptyHolder });
      })
      .catch((error) => {
        if (error instanceof NoStorage) {
          setNoStorage(true);
          setPhase({ kind: "setup", carry: emptyHolder });
        } else setPhase({ kind: "error" });
      });
    askToKeepStorage();
    const onPop = (event: PopStateEvent) => setScreen((event.state as Screen | null) ?? { name: "album" });
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", readHash);
    };
  }, []);

  const lock = useCallback(() => {
    if (!envelope.current) return;
    latest.current = null;
    setUnlocked(null);
    setScreen({ name: "album" });
    setPhase({ kind: "locked", envelope: envelope.current });
  }, []);

  useEffect(() => {
    let hiddenAt = 0;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS && !noStorage) lock();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [lock, noStorage]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const go = useCallback((next: Screen, replace = false) => {
    try {
      if (replace) history.replaceState(next, "");
      else history.pushState(next, "");
    } catch {
      /* Some embedded previews refuse history changes. Moving between screens still works. */
    }
    setScreen(next);
    window.scrollTo(0, 0);
  }, []);
  const back = useCallback(() => {
    if (history.state && history.length > 1) history.back();
    else go({ name: "album" }, true);
  }, [go]);

  const open = useCallback((next: Unlocked, sealed: Stored | null) => {
    latest.current = next;
    setUnlocked(next);
    setPhase({ kind: "open" });
    if (sealed) {
      envelope.current = sealed;
      if (!noStorage) saveEnvelope(sealed).catch(() => setNotice("Album couldn't save on this phone. Try again before closing Album."));
    }
  }, [noStorage]);

  const saves = useRef(0);
  const commit = useCallback((next: Unlocked): Promise<void> => {
    latest.current = next;
    setUnlocked(next);
    const mine = ++saves.current;
    return lockVault(next)
      .then((sealed) => {
        // Encrypting takes a moment; if a newer change has started meanwhile, only the newer one is saved.
        if (mine !== saves.current) return;
        envelope.current = sealed;
        return noStorage ? undefined : saveEnvelope(sealed);
      })
      .catch(() => setNotice("Album couldn't save that change on this phone. Try again before closing Album."));
  }, [noStorage]);
  const setVault = useCallback((vault: Vault) => {
    if (latest.current) commit({ ...latest.current, vault });
  }, [commit]);
  /** Records the person's yes, waits until it is saved, then sends them back to the app with the answer. */
  const allowAsk = useCallback(async () => {
    const current = latest.current;
    if (!current || !ask?.ok) return;
    const holder = allow(current.vault.holder, ask.request, nowIso());
    await commit({ ...current, vault: { ...current.vault, holder } });
    location.assign(answerAddress(ask.request, answerFor(holder, ask.request, Date.now())));
  }, [ask, commit]);
  const declineAsk = useCallback(() => {
    if (ask?.ok) location.assign(answerAddress(ask.request, declined(ask.request)));
  }, [ask]);
  useEffect(() => {
    // Already allowed for every card asked about: answer at once, once Album is open.
    if (phase.kind !== "open" || !ask?.ok || !latest.current) return;
    const holder = latest.current.vault.holder;
    if (alreadyAllowed(holder, ask.request)) location.assign(answerAddress(ask.request, answerFor(holder, ask.request, Date.now())));
  }, [phase.kind, ask]);
  const update = useCallback((holder: HolderState) => {
    if (latest.current) setVault({ ...latest.current.vault, holder });
  }, [setVault]);

  const receive = useCallback(
    (raw: string): string | null => {
      const current = latest.current;
      if (!current) return null;
      const text = unwrapInput(raw);
      const vault = recoverKeysFor(current.vault, text, nowIso());
      const outcome: ImportOutcome = importFile(vault.holder, text, nowIso());
      if (outcome.kind === "rejected") return outcome.reason;
      setVault({ ...vault, holder: outcome.state });
      if (outcome.kind === "added") {
        setNotice("Added to your Album.");
        go({ name: "card", id: outcome.id });
      } else if (outcome.kind === "quarantined") go({ name: "check" });
      else if (outcome.kind === "duplicate") setNotice("You already have this card.");
      else if (outcome.kind === "revocations")
        setNotice(outcome.revokedHere === 0 ? "Withdrawn list checked. None of your cards from this issuer are withdrawn." : "Withdrawn list checked. " + outcome.revokedHere + " of your cards from this issuer are withdrawn.");
      else if (outcome.kind === "issuance")
        setNotice(
          "Issuing log checked. " + outcome.listedHere + " of your cards from this issuer " + (outcome.listedHere === 1 ? "is" : "are") + " on it" +
            (outcome.unlistedHere > 0 ? ", and " + outcome.unlistedHere + " should be but " + (outcome.unlistedHere === 1 ? "isn't." : "aren't.") : "."),
        );
      else if (outcome.kind === "bundle")
        setNotice(outcome.added + " added, " + outcome.quarantined + " waiting to be checked, " + outcome.duplicate + " you already had, " + outcome.rejected + " refused.");
      return null;
    },
    [setVault, go],
  );

  useEffect(() => {
    if (phase.kind === "open" && pendingLink.current) {
      const link = pendingLink.current;
      pendingLink.current = null;
      const problem = receive(link);
      if (problem) setNotice(problem);
    }
  }, [phase.kind, receive, linkTick]);

  const state = unlocked?.vault.holder ?? null;
  const views = useMemo(() => (state ? viewCards(state, Date.now()) : []), [state]);

  /** Looks up an issuer's log and withdrawn list. Only ever when the person taps Check. Returns what to tell them. */
  const checkIssuer = useCallback(async (issuer: string): Promise<string> => {
    let copy;
    try {
      copy = await fetchCopy(issuer);
    } catch (error) {
      return (error as Error).message;
    }
    // Read after the wait, so nothing changed meanwhile is lost. Locked meanwhile: nothing to update.
    const current = latest.current;
    if (!current) return "";
    let holder = current.vault.holder;
    const problems: string[] = [];
    for (const file of [copy.log, copy.withdrawn]) {
      if (file === null) continue;
      const outcome = importFile(holder, file, nowIso());
      if (outcome.kind === "rejected") problems.push(outcome.reason);
      else holder = outcome.state;
    }
    if (holder !== current.vault.holder) setVault({ ...current.vault, holder });
    if (copy.withdrawn === null) problems.push("No list of withdrawn cards was found.");
    return [...problems, copy.reached + " of " + copy.asked + " Nostr servers answered."].join(" ");
  }, [setVault]);

  const makeCardKey = useCallback((label: string): boolean => {
    const current = latest.current;
    if (!current) return false;
    const vault = makeKey(current.vault, label, nowIso());
    if (!vault) return false;
    setVault(vault);
    return true;
  }, [setVault]);
  const tryExamples = useCallback(() => {
    const current = latest.current;
    if (!current) return;
    const vault = makeKey(current.vault, "Example issuer", nowIso()) ?? current.vault;
    const holderKey = deriveKey(vault.words, vault.nextIndex - 1);
    setVault({ ...vault, holder: withExampleCards(vault.holder, nowIso(), holderKey) });
  }, [setVault]);

  const banner = noStorage && (
    <div className="know" role="note" style={{ margin: "12px 20px 0", width: "auto", cursor: "default" }}>
      {Icon.info()}
      <span className="small">This browser gives Album nowhere to keep cards, so everything here goes when you close it.</span>
    </div>
  );

  if (phase.kind === "error")
    return (
      <main className="app">
        <div className="screen">
          <h1 className="h1 sm">Album couldn't read what it has stored</h1>
          <p className="small">Nothing has been changed or deleted. Your recovery words and a backup file can bring your cards back in a fresh copy of Album.</p>
        </div>
      </main>
    );
  if (phase.kind === "loading")
    return (
      <main className="app">
        <div className="screen">
          <p className="soft">Opening your Album…</p>
        </div>
      </main>
    );
  if (phase.kind === "setup")
    return (
      <main className="app">
        {banner}
        <SetupScreen carry={phase.carry} onDone={open} />
      </main>
    );
  if (phase.kind === "locked" || !unlocked || !state)
    return (
      <main className="app">
        <LockedScreen
          envelope={phase.kind === "locked" ? phase.envelope : envelope.current!}
          onOpen={async (next) => open(next, envelope.current?.v === 1 ? await lockVault(next) : null)}
          onStartAgain={() => setPhase({ kind: "setup", carry: emptyHolder })}
        />
      </main>
    );

  if (prove)
    return (
      <main className="app">
        {prove === "bad" ? (
          <div className="screen">
            <h1 className="h1 sm">Album can't read this request</h1>
            <p className="small">Ask whoever is checking to make a new one. Nothing was signed.</p>
            <button type="button" className="btn" onClick={() => setProve(null)}>
              Go to my Album
            </button>
          </div>
        ) : (
          <ProveScreen key={prove.challenge} request={prove} state={state} views={views} onDone={() => setProve(null)} />
        )}
      </main>
    );
  if (ask)
    return (
      <main className="app">
        {ask.ok ? (
          <AskScreen key={ask.request.state} ask={ask.request} preview={answerFor(allow(state, ask.request, nowIso()), ask.request, Date.now())} onAllow={allowAsk} onDecline={declineAsk} alreadyAllowed={alreadyAllowed(state, ask.request)} />
        ) : (
          <div className="screen">
            <h1 className="h1 sm">Album can't answer this</h1>
            <p className="small">{ask.reason}</p>
            <p className="small soft">Nothing was sent anywhere.</p>
            <button type="button" className="btn" onClick={() => setAsk(null)}>
              Go to my Album
            </button>
          </div>
        )}
      </main>
    );

  const tab = screen.name === "add" ? "add" : screen.name === "apps" ? "apps" : "album";
  const showTabs = screen.name === "album" || screen.name === "add" || screen.name === "apps";
  const vault = unlocked.vault;
  return (
    <main className="app">
      {banner}
      {notice && (
        <div className="notice" role="status" style={{ margin: "12px 20px 0" }}>
          {notice}
        </div>
      )}
      {screen.name === "album" && <AlbumScreen state={state} views={views} go={go} update={update} tryExamples={tryExamples} />}
      {screen.name === "card" && <CardScreen views={views} id={screen.id} back={back} checkIssuer={checkIssuer} state={state} update={update} setNotice={setNotice} />}
      {screen.name === "add" && <AddScreen state={state} receive={receive} makeCardKey={makeCardKey} setNotice={setNotice} />}
      {screen.name === "check" && <CheckScreen state={state} views={views} back={back} update={update} go={go} setNotice={setNotice} />}
      {screen.name === "apps" && (
        <AppsScreen
          state={state}
          views={views}
          update={update}
          setNotice={setNotice}
          vault={vault}
          setVault={setVault}
          lock={noStorage ? null : lock}
          checkPasscode={(passcode) => passcodeOpens(unlocked, passcode)}
          passkeyOn={!!unlocked.passkey}
          passkeyPossible={passkeysPossible() && !noStorage}
          turnOnPasskey={async () => {
            const made = await makePasskey();
            if (!made.ok) return made.reason;
            if (latest.current) commit(await addPasskey(latest.current, made.id, made.salt, made.output));
            setNotice("Your fingerprint or face now opens Album.");
            return null;
          }}
          turnOffPasskey={() => {
            if (latest.current) commit(removePasskey(latest.current));
            setNotice("Album now opens with your passcode only.");
          }}
          checkPasskey={async () => {
            const current = latest.current;
            if (!current?.passkey || !envelope.current || envelope.current.v !== 2) return false;
            const output = await usePasskey(current.passkey.id, current.passkey.salt);
            if (!output) return false;
            try {
              await unlockWithPasskey(envelope.current, output);
              return true;
            } catch {
              return false;
            }
          }}
        />
      )}
      {showTabs && (
        <nav className="tabs" aria-label="Main">
          <button type="button" aria-current={tab === "album" ? "page" : undefined} onClick={() => go({ name: "album" }, true)}>
            {Icon.album()}Album
          </button>
          <button type="button" aria-current={tab === "add" ? "page" : undefined} onClick={() => go({ name: "add" }, true)}>
            {Icon.plus(24)}Add
          </button>
          <button type="button" aria-current={tab === "apps" ? "page" : undefined} onClick={() => go({ name: "apps" }, true)}>
            {Icon.apps()}Apps
          </button>
        </nav>
      )}
    </main>
  );
}

type Go = (screen: Screen, replace?: boolean) => void;
type Update = (state: HolderState) => void;

const isExample = (view: CardView) => view.held.definition.content.includes('"issuerName":"Example ');

function AlbumScreen({ state, views, go, update, tryExamples }: { state: HolderState; views: CardView[]; go: Go; update: Update; tryExamples: () => void }) {
  const held = views.filter((view) => view.held.status === "held");
  const waiting = views.filter((view) => view.held.status === "quarantined");
  const allDecks = decks(views);
  const examples = views.filter(isExample);
  const removeExamples = () => {
    let next = state;
    for (const view of examples) next = removeCard(next, view.id);
    const exampleIssuers = new Set(examples.map((view) => view.held.award.pubkey));
    for (const pubkey of exampleIssuers) next = untrustIssuer(next, pubkey);
    next = { ...next, keys: next.keys.filter((key) => key.label !== "Example issuer") };
    update(next);
  };
  return (
    <div className="screen">
      <div className="between">
        <div className="col" style={{ gap: 4 }}>
          <h1 className="h1">Album</h1>
          <p className="soft" style={{ fontSize: 15 }}>
            {held.length} {held.length === 1 ? "card" : "cards"} on {allDecks.length} {allDecks.length === 1 ? "page" : "pages"}
          </p>
        </div>
        <button type="button" className="round" aria-label="Add a card" onClick={() => go({ name: "add" }, true)}>
          {Icon.plus()}
        </button>
      </div>

      {waiting.length > 0 && (
        <button type="button" className="know" onClick={() => go({ name: "check" })} style={{ alignItems: "center" }}>
          {Icon.info()}
          <span className="col grow" style={{ gap: 2 }}>
            <span style={{ fontWeight: 600, fontSize: 15 }}>
              {waiting.length} {waiting.length === 1 ? "card" : "cards"} waiting to be checked
            </span>
            <span className="tiny soft">Kept out of your Album until you decide</span>
          </span>
          {Icon.chevron()}
        </button>
      )}

      {held.length === 0 && waiting.length === 0 && (
        <div className="panel">
          <h2 className="h3">No cards yet</h2>
          <p className="small">An issuer sends you a card as a file, a QR code or a link. Album checks its signature and keeps it on this phone.</p>
          <button type="button" className="btn" onClick={() => go({ name: "add" }, true)}>
            Add a card
          </button>
          <button type="button" className="btn second" onClick={tryExamples}>
            Try it with example cards
          </button>
        </div>
      )}

      {allDecks.map((deck) => (
        <section key={deck.issuer} className="stack" aria-label={deck.label}>
          <div className="deckhead">
            <h2 className="h2">{deck.label}</h2>
            <span className="small soft">{deck.cards.length}</span>
          </div>
          <p className="tiny soft">
            {deck.tier === "trusted" ? "An issuer you trust" : deck.tier === "unknown" ? "An issuer you don't trust any more" : "Built in"} · <span className="mono">{shortNpub(deck.issuer)}</span>
          </p>
          <div className="grid">
            {deck.cards.map((view) => (
              <CardFace key={view.id} view={view} onOpen={() => go({ name: "card", id: view.id })} />
            ))}
          </div>
        </section>
      ))}

      {examples.length > 0 && (
        <button type="button" className="btn danger" onClick={removeExamples}>
          Remove the example cards
        </button>
      )}
    </div>
  );
}

function CardScreen({ views, id, back, checkIssuer, state, update, setNotice }: { views: CardView[]; id: string; back: () => void; checkIssuer: (issuer: string) => Promise<string>; state: HolderState; update: Update; setNotice: (text: string) => void }) {
  const [looking, setLooking] = useState(false);
  const [found, setFound] = useState("");
  const [side, setSide] = useState<"front" | "back">("front");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const view = views.find((item) => item.id === id);
  if (!view)
    return (
      <div className="screen">
        <BackButton back={back} />
        <p>This card isn't in your Album any more.</p>
      </div>
    );
  const card = view.card;
  const checks = view.checks;
  const share = async () => {
    const link = cardLink(location.href, packCard(view.held.definition, view.held.award));
    try {
      if (navigator.share) await navigator.share({ title: card?.definition.title ?? "Card", url: link });
      else {
        await navigator.clipboard.writeText(link);
        setNotice("Card link copied.");
      }
    } catch {
      /* The person closed the share sheet. Nothing to do. */
    }
  };
  return (
    <div className="screen">
      <div className="between" style={{ alignItems: "center" }}>
        <BackButton back={back} />
        <div className="toggle" role="group" aria-label="Side of the card">
          <button type="button" aria-pressed={side === "front"} onClick={() => setSide("front")}>
            Front
          </button>
          <button type="button" aria-pressed={side === "back"} onClick={() => setSide("back")}>
            Back
          </button>
        </div>
      </div>

      {side === "front" && <CardFace view={view} big />}

      {side === "back" && (
        <div className="panel facts" style={{ padding: 22 }}>
          <h1 className="h2">{card?.definition.title ?? "Broken card"}</h1>
          {card ? (
            <>
              <Fact k="What it proves" v={card.definition.description} />
              <Fact k="On this card" v={card.claims.claim} />
              <Fact k="How it's earned" v={card.definition.criteria} />
              <div className="col" style={{ gap: 4 }}>
                <span className="k">Issued by</span>
                <span className="v">{checks.issuerLabel}</span>
                <span className="mono soft">{shortNpub(card.issuer)}</span>
              </div>
              <Fact k="Issued" v={formatDate(card.awardedAt)} />
            </>
          ) : (
            <p className="small">{view.problem}</p>
          )}
          <div className="stack">
            {checks.signature === "valid" ? (
              <div className="okbox">{Icon.tick()}<span><strong>Signature checked.</strong> This card is exactly as the issuer signed it.</span></div>
            ) : (
              <div className="badbox">{Icon.cross()}<span><strong>The signature doesn't match.</strong> This card has been altered or forged.</span></div>
            )}
            {card?.selfCertified && (
              <div className="know" style={{ cursor: "default" }}>
                {Icon.info()}
                <span className="small"><strong>Self-certified.</strong> The key that signed this card is the key it was given to, so its holder is vouching for themselves. It's worth what you think of their word.</span>
              </div>
            )}
            {checks.status === "active" && checks.statusAsOf && (
              <div className="okbox">{Icon.tick()}<span>Not withdrawn, as of the issuer's list checked {formatDate(Date.parse(checks.statusAsOf) / 1000)}</span></div>
            )}
            {checks.status === "unknown" && card && <p className="tiny soft">Not yet checked against the issuer's list of withdrawn cards.</p>}
            {checks.status === "revoked" && <div className="badbox">{Icon.cross()}<span><strong>Withdrawn.</strong> The issuer has withdrawn this card.</span></div>}
            {checks.status === "expired" && <div className="badbox">{Icon.cross()}<span><strong>Expired.</strong> This card's date has passed.</span></div>}
            {checks.listing && (
              <div className="okbox">
                {Icon.tick()}
                <span>
                  <strong>On the issuer's public log</strong> since {formatDate(checks.listing.listedAt)}. {checks.listing.count.toLocaleString("en-GB")} of this card given by the time of the log you checked.
                  {checks.listing.block !== undefined && " Its date stamp names Bitcoin block " + checks.listing.block.toLocaleString("en-GB") + ". Album doesn't look the block up."}
                </span>
              </div>
            )}
            {checks.issuance === "unlisted" && (
              <div className="know" style={{ cursor: "default" }}>
                {Icon.info()}
                <span className="small"><strong>Not on the issuer's public log.</strong> The issuer signed this card but hasn't listed it. Ask them why.</span>
              </div>
            )}
            {checks.issuance === "unknown" && card && <p className="tiny soft">Not yet checked against the issuer's public log of cards given.</p>}
            {checks.holderKey === "yours" && card && (
              <div className="okbox">{Icon.tick()}<span><strong>Yours.</strong> Given to one of your card keys, so you can prove it.</span></div>
            )}
            {checks.holderKey === "not-yours" && card && (
              <div className="know" style={{ cursor: "default" }}>
                {Icon.info()}
                <span className="small">This card was given to a key that isn't in this Album, so you can't prove it's yours.</span>
              </div>
            )}
          </div>
          {card && (
            <div className="stack">
              <button type="button" className="btn second" disabled={looking} onClick={() => { setLooking(true); setFound(""); checkIssuer(card.issuer).then(setFound).finally(() => setLooking(false)); }}>
                {looking ? "Checking…" : "Check with the issuer"}
              </button>
              {found && <p className="small" role="status">{found}</p>}
              <p className="tiny soft">This asks public Nostr servers for the issuer's log and withdrawn list. They see your internet address and which issuer you asked about, not which card.</p>
            </div>
          )}
          <p className="tiny soft">A card gives you nothing to spend. What it means is up to each app that asks to see it.</p>
        </div>
      )}

      <div className="stack">
        <button type="button" className="btn second" onClick={share}>
          Share this card
        </button>
        <p className="tiny soft">Whoever you send it to sees the card and the card key it was given to.</p>
        {!confirmRemove ? (
          <button type="button" className="btn danger" onClick={() => setConfirmRemove(true)}>
            Remove from Album
          </button>
        ) : (
          <div className="badbox" style={{ flexDirection: "column" }}>
            <strong>Remove this card?</strong>
            <span>It's gone from this phone unless you have a backup or the issuer sends it again.</span>
            <div className="row">
              <button type="button" className="btn small" style={{ background: "#A3111D" }} onClick={() => { update(removeCard(state, view.id)); back(); }}>
                Remove it
              </button>
              <button type="button" className="btn small second" onClick={() => setConfirmRemove(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

type Detector = { detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type DetectorClass = { new (options: { formats: string[] }): Detector };
function detectorClass(): DetectorClass | null {
  return (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector ?? null;
}

function Scanner({ onRead, onClose }: { onRead: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    const Detector = detectorClass();
    if (!Detector) return;
    const detector = new Detector({ formats: ["qr_code"] });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then((media) => {
        if (stopped) return media.getTracks().forEach((track) => track.stop());
        stream = media;
        if (video.current) {
          video.current.srcObject = media;
          video.current.play().catch(() => undefined);
        }
        const look = async () => {
          if (stopped || !video.current) return;
          try {
            const found = await detector.detect(video.current);
            if (found[0]?.rawValue) return onRead(found[0].rawValue);
          } catch {
            /* Not ready yet; try again. */
          }
          timer = window.setTimeout(look, 300);
        };
        look();
      })
      .catch(() => setProblem("Album couldn't use the camera. Check the camera permission for this site."));
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [onRead]);
  return (
    <div className="stack">
      {problem ? <p className="small">{problem}</p> : <video ref={video} className="scan" muted playsInline aria-label="Camera view for scanning" />}
      <button type="button" className="btn second" onClick={onClose}>
        Stop scanning
      </button>
    </div>
  );
}

function AddScreen({ state, receive, makeCardKey, setNotice }: { state: HolderState; receive: (raw: string) => string | null; makeCardKey: (label: string) => boolean; setNotice: (text: string) => void }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [keyLabel, setKeyLabel] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const canScan = detectorClass() !== null && !!navigator.mediaDevices?.getUserMedia;
  const tryAdd = (raw: string) => {
    const reason = receive(raw);
    setProblem(reason);
    if (!reason) setText("");
  };
  const onRead = useCallback((value: string) => {
    setScanning(false);
    setProblem(receive(value));
  }, [receive]);
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 8_000_000) return setProblem("That file is too large to be a card.");
    tryAdd(await file.text());
    if (fileInput.current) fileInput.current.value = "";
  };
  const makeKey = () => {
    const label = keyLabel.trim();
    if (!label) return;
    if (!makeCardKey(label)) return setNotice("Album couldn't make that key. Use a shorter name, up to 60 letters.");
    setKeyLabel("");
  };
  const copy = async (pubkey: string) => {
    try {
      await navigator.clipboard.writeText(npub(pubkey));
      setNotice("Card key copied.");
    } catch {
      setNotice("Album couldn't copy. Press and hold the key to copy it.");
    }
  };
  return (
    <div className="screen">
      <div className="col">
        <h1 className="h1 sm" style={{ fontSize: 34 }}>Add a card</h1>
        <p className="soft" style={{ fontSize: 15 }}>Cards stay on this phone. Nothing is published unless you choose to share it.</p>
      </div>

      {scanning ? (
        <Scanner onRead={onRead} onClose={() => setScanning(false)} />
      ) : (
        <div className="stack">
          {canScan && (
            <button type="button" className="btn big" onClick={() => setScanning(true)}>
              {Icon.qr()}Scan a QR code
            </button>
          )}
          <button type="button" className="btn big second" style={{ minHeight: 64 }} onClick={() => fileInput.current?.click()}>
            {Icon.file()}Open a card file
          </button>
          <input ref={fileInput} type="file" accept=".json,application/json,text/plain" className="sr" tabIndex={-1} aria-hidden="true" onChange={(event) => onFile(event.target.files?.[0])} />
          <div className="field">
            <label htmlFor="paste">Or paste a card link or card file</label>
            <textarea id="paste" className="input" value={text} onChange={(event) => setText(event.target.value)} placeholder="Paste here" />
            <button type="button" className="btn" disabled={!text.trim()} onClick={() => tryAdd(text)}>
              Add
            </button>
          </div>
          <p className="tiny soft">An issuer's withdrawn-cards list or issuing log is added the same way. Or tap Check with the issuer on the back of a card.</p>
        </div>
      )}

      {problem && (
        <div className="badbox" role="alert">
          {Icon.cross()}
          <span>{problem}</span>
        </div>
      )}

      <section className="panel" aria-labelledby="keys">
        <h2 id="keys" className="h3">Your card keys</h2>
        <p className="small" style={{ color: "#3E424A" }}>
          An issuer sends a card to a key. Each key comes from your recovery words, so the words bring it back. Make one key for each issuer, so issuers can't link your cards together. Give it to the issuer privately. For The Kop Fund, you sign a message with your lock naming this key. Never post it beside your lock.
        </p>
        {state.keys.map((key) => (
          <div key={key.publicKey} className="col" style={{ gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 15 }}>{key.label}</span>
            <div className="row" style={{ gap: 8 }}>
              <code className="code">{npub(key.publicKey)}</code>
              <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => copy(key.publicKey)}>
                Copy
              </button>
            </div>
          </div>
        ))}
        <div className="field">
          <label htmlFor="keylabel">Make a key for an issuer</label>
          <div className="row" style={{ gap: 8 }}>
            <input id="keylabel" className="input" value={keyLabel} maxLength={60} onChange={(event) => setKeyLabel(event.target.value)} placeholder="Issuer's name" />
            <button type="button" className="btn small" style={{ width: "auto", minHeight: 48 }} disabled={!keyLabel.trim()} onClick={makeKey}>
              Make
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

function CheckScreen({ state, views, back, update, go, setNotice }: { state: HolderState; views: CardView[]; back: () => void; update: Update; go: Go; setNotice: (text: string) => void }) {
  const waiting = views.filter((view) => view.held.status === "quarantined");
  return (
    <div className="screen">
      <BackButton back={back} />
      {waiting.length === 0 ? (
        <>
          <h1 className="h1 sm">Nothing waiting</h1>
          <p className="small soft">Every card you've added is in your Album.</p>
        </>
      ) : (
        waiting.map((view) => <WaitingCard key={view.id} view={view} state={state} update={update} go={go} setNotice={setNotice} />)
      )}
    </div>
  );
}

function WaitingCard({ view, state, update, go, setNotice }: { view: CardView; state: HolderState; update: Update; go: Go; setNotice: (text: string) => void }) {
  const card = view.card;
  const [label, setLabel] = useState(card?.definition.issuerName ?? "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (!card) return null;
  const unknownIssuer = view.checks.issuerTier === "unknown";
  const notYours = view.checks.holderKey === "not-yours";
  const trust = () => {
    const name = label.trim();
    if (!name) return;
    update(acceptCard(state, view.id, nowIso(), name));
    setNotice("You now trust " + name + ". The card is in your Album.");
    go({ name: "card", id: view.id }, true);
  };
  const keep = () => {
    update(acceptCard(state, view.id, nowIso()));
    go({ name: "card", id: view.id }, true);
  };
  return (
    <section className="stack" style={{ gap: 16, paddingBottom: 20, borderBottom: "1px solid #D8D3C6" }}>
      <h1 className="h1 sm">{unknownIssuer ? "You don't know this issuer yet" : "This card isn't addressed to you"}</h1>
      <div className="row" style={{ gap: 16 }}>
        <div style={{ width: 96, height: 128, flexShrink: 0, borderRadius: 12, border: "2px dashed #8A5A00", background: "repeating-linear-gradient(135deg,#FBF1DC 0 10px,#F6F3EC 10px 20px)", display: "flex", alignItems: "flex-end", padding: 10 }}>
          <span style={{ fontFamily: "var(--display)", fontWeight: 800, fontSize: 15, lineHeight: 1.1 }}>{card.definition.title}</span>
        </div>
        <div className="col">
          <span className="tiny soft">Says it's from</span>
          <span style={{ fontSize: 16, fontWeight: 600 }}>{card.definition.issuerName}</span>
          <span className="mono soft">{shortNpub(card.issuer)}</span>
          <span className="swatch" style={{ width: 24, height: 8, borderRadius: 4, background: issuerColour(card.issuer) }} aria-hidden="true" />
        </div>
      </div>
      <div className="know" style={{ cursor: "default" }}>
        {Icon.info()}
        <div className="col" style={{ gap: 4 }}>
          <span style={{ fontSize: 14, fontWeight: 600 }}>Know this before you go on</span>
          <span className="small">
            {unknownIssuer
              ? "The card's signature is real. Album can't tell you who owns the key that made it. Anyone can call themselves anything. Check the key with the issuer another way first."
              : "It was given to a key that isn't in this Album. You can keep it, but you can't prove it's yours."}
          </span>
        </div>
      </div>
      {card.selfCertified && <p className="small"><strong>Self-certified.</strong> The key that signed this card is the key it was given to, so its holder is vouching for themselves.</p>}
      {unknownIssuer && notYours && <p className="small">It was also given to a key that isn't in this Album, so even once you trust the issuer you can't prove it's yours.</p>}
      <p className="small soft">Until you decide, this card stays out of your Album and no app can see it.</p>
      {unknownIssuer ? (
        <div className="field">
          <label htmlFor={"label-" + view.id}>Your name for this issuer</label>
          <input id={"label-" + view.id} className="input" value={label} maxLength={60} onChange={(event) => setLabel(event.target.value)} />
          <button type="button" className="btn" disabled={!label.trim()} onClick={trust}>
            Trust this issuer
          </button>
        </div>
      ) : (
        <button type="button" className="btn" onClick={keep}>
          Keep it anyway
        </button>
      )}
      {!confirmDelete ? (
        <button type="button" className="btn danger" onClick={() => setConfirmDelete(true)}>
          Delete this card
        </button>
      ) : (
        <div className="row">
          <button type="button" className="btn small" style={{ background: "#A3111D", width: "auto" }} onClick={() => update(removeCard(state, view.id))}>
            Delete it
          </button>
          <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => setConfirmDelete(false)}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}

function AppsScreen({ state, views, update, setNotice, vault, setVault, lock, checkPasscode, passkeyOn, passkeyPossible, turnOnPasskey, turnOffPasskey, checkPasskey }: {
  state: HolderState; views: CardView[]; update: Update; setNotice: (text: string) => void;
  vault: Vault; setVault: (vault: Vault) => void; lock: (() => void) | null; checkPasscode: (passcode: string) => Promise<boolean>;
  passkeyOn: boolean; passkeyPossible: boolean; turnOnPasskey: () => Promise<string | null>; turnOffPasskey: () => void; checkPasskey: () => Promise<boolean>;
}) {
  const [passkeyProblem, setPasskeyProblem] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pendingBackup, setPendingBackup] = useState<{ holder: HolderState; nextIndex: number } | null>(null);
  const [showWords, setShowWords] = useState<"no" | "ask" | "yes">("no");
  const [passcode, setPasscode] = useState("");
  const [wrong, setWrong] = useState(false);
  const save = async () => {
    const blob = new Blob([await makeBackup(vault)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "album-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const onFile = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = "";
    if (!file) return;
    if (file.size > 20_000_000) return setNotice("That file is too large to be an Album backup.");
    const read = await readBackup(await file.text(), vault.words);
    if (!read.ok) return setNotice(read.reason);
    setPendingBackup({ holder: read.holder, nextIndex: read.nextIndex });
  };
  const reveal = async () => {
    const ok = await checkPasscode(passcode);
    setWrong(!ok);
    if (ok) {
      setShowWords("yes");
      setPasscode("");
    }
  };
  const countFrom = (pubkey: string) => views.filter((view) => view.held.status === "held" && view.held.award.pubkey === pubkey).length;
  return (
    <div className="screen" style={{ gap: 22 }}>
      <div className="between" style={{ alignItems: "center" }}>
        <h1 className="h1 sm" style={{ fontSize: 34 }}>Apps</h1>
        {lock && (
          <button type="button" className="btn small second" style={{ width: "auto" }} onClick={lock}>
            Lock Album
          </button>
        )}
      </div>

      <section className="col" style={{ gap: 4 }}>
        <h2 className="tiny soft" style={{ margin: "0 0 6px", fontWeight: 600 }}>Apps you've shown cards to</h2>
        {state.grants.length === 0 ? (
          <p className="small">No app has asked to see your cards yet. Apps that work with Album will ask here, one request at a time.</p>
        ) : (
          state.grants.map((grant) => (
            <div key={grant.app} className="listrow">
              <div className="col grow" style={{ gap: 2 }}>
                <span style={{ fontSize: 15, fontWeight: 600 }}>{grant.app}</span>
                <span className="tiny soft">Can ask about {grant.slugs.length} {grant.slugs.length === 1 ? "card" : "cards"}</span>
              </div>
              <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => update(revokePlug(state, grant.app))}>
                Stop
              </button>
            </div>
          ))
        )}
      </section>

      <section className="col" style={{ gap: 4 }}>
        <h2 className="tiny soft" style={{ margin: "0 0 6px", fontWeight: 600 }}>Issuers you trust</h2>
        {state.trusted.length === 0 && <p className="small">None yet. You choose whom to trust when a card from a new issuer arrives.</p>}
        {state.trusted.map((issuer) => (
          <div key={issuer.pubkey} className="listrow">
            <span className="swatch" style={{ background: issuerColour(issuer.pubkey) }} aria-hidden="true" />
            <div className="col grow" style={{ gap: 2 }}>
              <span style={{ fontSize: 15, fontWeight: 600 }}>{issuer.label}</span>
              <span className="tiny soft">{countFrom(issuer.pubkey)} {countFrom(issuer.pubkey) === 1 ? "card" : "cards"} · <span className="mono">{shortNpub(issuer.pubkey)}</span></span>
            </div>
            <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => update(untrustIssuer(state, issuer.pubkey))}>
              Stop trusting
            </button>
          </div>
        ))}
      </section>

      {(passkeyOn || passkeyPossible) && (
        <section className="panel">
          <h2 className="h3">Fingerprint or face</h2>
          <p className="small" style={{ color: "#3E424A" }}>
            {passkeyOn
              ? "On. Your fingerprint or face opens Album, through a passkey. Your passcode still works."
              : "Open Album with your fingerprint or face instead of typing your passcode. Album makes a passkey for it; on Android, Google Password Manager keeps passkeys and can sync them to your other signed-in devices."}
          </p>
          {passkeyProblem && <p className="small" style={{ color: "#A3111D" }} role="alert">{passkeyProblem}</p>}
          {passkeyOn ? (
            <button type="button" className="btn second" onClick={turnOffPasskey}>
              Turn it off
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={passkeyBusy}
              onClick={async () => {
                setPasskeyBusy(true);
                setPasskeyProblem(await turnOnPasskey());
                setPasskeyBusy(false);
              }}
            >
              {passkeyBusy ? "Waiting for your phone…" : "Turn it on"}
            </button>
          )}
        </section>
      )}

      <section className="panel">
        <h2 className="h3">Your recovery words</h2>
        <p className="small" style={{ color: "#3E424A" }}>Every card key comes from your 12 words. With them, a new phone gets every key back. Without them, a lost phone means cards you can never prove again.</p>
        {showWords === "no" && (
          <button type="button" className="btn second" onClick={() => setShowWords("ask")}>
            Show my recovery words
          </button>
        )}
        {showWords === "ask" && passkeyOn && (
          <button
            type="button"
            className="btn"
            onClick={async () => {
              if (await checkPasskey()) setShowWords("yes");
              else setWrong(true);
            }}
          >
            Use fingerprint or face
          </button>
        )}
        {showWords === "ask" && (
          <div className="field">
            <label htmlFor="showpass">{passkeyOn ? "Or your passcode" : "Your passcode"}</label>
            <input id="showpass" className="input" type="password" autoComplete="current-password" value={passcode} onChange={(event) => setPasscode(event.target.value)} />
            {wrong && <p className="small" style={{ color: "#A3111D" }}>That didn't open it. Try again.</p>}
            <button type="button" className="btn" disabled={!passcode} onClick={reveal}>
              Show them
            </button>
          </div>
        )}
        {showWords === "yes" && (
          <>
            <ol className="words">
              {vault.words.split(" ").map((word, index) => (
                <li key={index}>{word}</li>
              ))}
            </ol>
            <NoScreenshotsNote />
            <button type="button" className="btn second" onClick={() => setShowWords("no")}>
              Hide them
            </button>
          </>
        )}
      </section>

      <section className="panel">
        <h2 className="h3">Take your cards with you</h2>
        <p className="small" style={{ color: "#3E424A" }}>Save every card in one file. It's locked with your recovery words, so only they open it. Keep it somewhere other than this phone.</p>
        <button type="button" className="btn" onClick={save}>
          Save a backup file
        </button>
        <button type="button" className="btn second" onClick={() => fileInput.current?.click()}>
          Load a backup
        </button>
        <input ref={fileInput} type="file" accept=".json,application/json" className="sr" tabIndex={-1} aria-hidden="true" onChange={(event) => onFile(event.target.files?.[0])} />
        {pendingBackup && (
          <div className="badbox" style={{ flexDirection: "column" }}>
            <strong>Replace everything in this Album?</strong>
            <span>The backup has {pendingBackup.holder.cards.length} cards and {pendingBackup.holder.keys.length} card keys. What's here now will be gone.</span>
            <div className="row">
              <button
                type="button"
                className="btn small"
                style={{ background: "#A3111D", width: "auto" }}
                onClick={() => {
                  setVault({ ...vault, holder: pendingBackup.holder, nextIndex: Math.max(vault.nextIndex, pendingBackup.nextIndex) });
                  setPendingBackup(null);
                  setNotice("Backup loaded.");
                }}
              >
                Replace
              </button>
              <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => setPendingBackup(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>

      <a className="btn second" href="./check.html" style={{ textDecoration: "none" }}>
        Check someone else's card
      </a>

      <p className="tiny soft">Album keeps everything on this phone, locked. It contacts other servers only when you tap Check with the issuer. It locks itself after five minutes out of sight. Early build, not yet reviewed.</p>
      {state.cards.length === 0 && state.keys.length === 0 ? null : <ResetAlbum update={update} />}
    </div>
  );
}

function ResetAlbum({ update }: { update: Update }) {
  const [confirm, setConfirm] = useState(false);
  if (!confirm)
    return (
      <button type="button" className="btn danger" onClick={() => setConfirm(true)}>
        Empty this Album
      </button>
    );
  return (
    <div className="badbox" style={{ flexDirection: "column" }}>
      <strong>Empty this Album?</strong>
      <span>Every card on this phone is deleted. Your recovery words still bring the keys back, and a backup file brings the cards back.</span>
      <div className="row">
        <button type="button" className="btn small" style={{ background: "#A3111D", width: "auto" }} onClick={() => { update(emptyHolder); setConfirm(false); }}>
          Empty it
        </button>
        <button type="button" className="btn small second" style={{ width: "auto" }} onClick={() => setConfirm(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function ProveScreen({ request, state, views, onDone }: { request: ProveRequest; state: HolderState; views: CardView[]; onDone: () => void }) {
  const eligible = views.filter((view) => view.held.status === "held" && view.card && view.checks.signature === "valid" && view.checks.holderKey === "yours");
  const matching = request.slug ? eligible.filter((view) => view.card!.slug === request.slug) : eligible;
  const [picked, setPicked] = useState<string | null>(matching.length === 1 ? matching[0].id : null);
  const [made, setMade] = useState<{ text: string; link: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const checkUrl = new URL("./check.html", location.href).toString();
  const prove = () => {
    if (!picked) return;
    const result = makeProof(state, picked, request, Math.floor(Date.now() / 1000));
    if (!result.ok) return setProblem(result.reason);
    setMade({ text: proofText(result.bundle), link: proofLink(checkUrl, result.bundle) });
  };
  const send = async () => {
    if (!made) return;
    try {
      if (navigator.share) await navigator.share({ title: "My card proof", url: made.link });
      else {
        await navigator.clipboard.writeText(made.link);
        setCopied(true);
      }
    } catch {
      /* closed */
    }
  };
  const copy = async () => {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.text);
      setCopied(true);
    } catch {
      setProblem("Album couldn't copy. Use Send instead.");
    }
  };
  if (made)
    return (
      <div className="screen">
        <h1 className="h1 sm">Proof ready</h1>
        <p className="small">Send it back to {request.audience}. It works once, for the next 10 minutes, and only for them.</p>
        <button type="button" className="btn" onClick={send}>
          Send it
        </button>
        <button type="button" className="btn second" onClick={copy}>
          {copied ? "Copied" : "Copy it"}
        </button>
        {problem && <p className="small" style={{ color: "#A3111D" }}>{problem}</p>}
        <button type="button" className="btn danger" style={{ color: "#16181D" }} onClick={onDone}>
          Back to my Album
        </button>
      </div>
    );
  return (
    <div className="screen" style={{ gap: 20, paddingTop: 40 }}>
      <div className="col" style={{ gap: 8 }}>
        <span className="small soft">{request.audience} asks</span>
        <h1 className="h1 sm">Prove you hold a card?</h1>
        <span className="tiny soft">Check code <strong className="mono" style={{ color: "#16181D", fontSize: 14 }}>{checkCode(request.challenge)}</strong>. It should match the code on their screen.</span>
      </div>
      {matching.length === 0 ? (
        <p className="small">{request.slug ? "You don't hold the card they asked about." : "You don't have a card you can prove yet."}</p>
      ) : (
        <fieldset className="stack" style={{ border: "none", padding: 0, margin: 0 }}>
          <legend className="small" style={{ fontWeight: 600, marginBottom: 8 }}>Which card?</legend>
          {matching.map((view) => (
            <label key={view.id} className="row panel" style={{ flexDirection: "row", padding: 14, cursor: "pointer", borderColor: picked === view.id ? "#16181D" : undefined }}>
              <input type="radio" name="card" checked={picked === view.id} onChange={() => setPicked(view.id)} style={{ width: 22, height: 22, accentColor: "#16181D" }} />
              <span className="col" style={{ gap: 3 }}>
                <span style={{ fontSize: 16, fontWeight: 600 }}>{view.card!.definition.title}</span>
                <span className="small soft">{view.checks.issuerLabel}{view.card!.selfCertified && " · Self-certified"}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="know" style={{ cursor: "default" }}>
        {Icon.info()}
        <span className="small">They'll see this card, what it says, who issued it, and the card key it was given to. Not your other cards, not your words. Your key for this issuer is used only for this issuer's cards, so it doesn't link to anything else.</span>
      </div>
      {problem && <p className="small" style={{ color: "#A3111D" }} role="alert">{problem}</p>}
      <div className="stack">
        <button type="button" className="btn" disabled={!picked} onClick={prove}>
          Prove it
        </button>
        <button type="button" className="btn second" onClick={onDone}>
          Don't
        </button>
      </div>
    </div>
  );
}

function AskScreen({ ask, preview, onAllow, onDecline, alreadyAllowed }: {
  ask: { name: string; place: string; slugs: string[] };
  preview: { ok: true; cards: PlugCard[] } | { ok: false };
  onAllow: () => Promise<void>; onDecline: () => void; alreadyAllowed: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const cards = preview.ok ? preview.cards : [];
  if (alreadyAllowed)
    return (
      <div className="screen">
        <p className="soft">Sending {ask.name} what you already allowed…</p>
      </div>
    );
  return (
    <div className="screen" style={{ gap: 20, paddingTop: 40 }}>
      <div className="col" style={{ gap: 8 }}>
        <span className="small soft">{ask.name} asks</span>
        <h1 className="h1 sm">
          {cards.length === 0 ? "Can it check for your cards?" : cards.length === 1 ? "Can it see your " + cards[0].title + " card?" : "Can it see " + cards.length + " of your cards?"}
        </h1>
        <span className="tiny soft">
          The answer goes to <strong style={{ color: "#16181D" }}>{ask.place}</strong>. Check that's the app you expect.
        </span>
      </div>

      {cards.length > 0 ? (
        <div className="stack">
          {cards.map((card) => (
            <div key={card.cardId} className="row panel" style={{ flexDirection: "row", padding: 14 }}>
              <div className="col" style={{ gap: 3 }}>
                <span style={{ fontSize: 16, fontWeight: 600 }}>{card.title}</span>
                <span className="small soft">{card.issuerLabel}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="small">You don't hold any of the cards it asked about. If you say yes, it learns only that.</p>
      )}

      <div className="grid">
        <div className="col" style={{ gap: 8 }}>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>It will see</h2>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14, lineHeight: 1.6 }}>
            <li>Each card's name</li>
            <li>Its stage</li>
            <li>What kind of issuer</li>
            <li>Whether it's still valid</li>
          </ul>
        </div>
        <div className="col" style={{ gap: 8 }}>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>It won't see</h2>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14, lineHeight: 1.6 }}>
            <li>Your card keys</li>
            <li>What a card says</li>
            <li>Any other card</li>
          </ul>
        </div>
      </div>

      <p className="small soft">It can check these again later without asking. Anything else, it has to ask for. You can stop it under Apps.</p>

      <div className="stack">
        <button type="button" className="btn" disabled={busy} onClick={async () => { setBusy(true); await onAllow(); }}>
          {busy ? "Sending…" : cards.length === 0 ? "Yes, tell it" : "Show it " + (cards.length === 1 ? "this card" : "these cards")}
        </button>
        <button type="button" className="btn second" disabled={busy} onClick={onDecline}>
          Don't show it
        </button>
      </div>
    </div>
  );
}

function BackButton({ back }: { back: () => void }) {
  return (
    <button type="button" className="back" onClick={back} aria-label="Go back">
      {Icon.back()}Back
    </button>
  );
}
function Fact({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="col" style={{ gap: 4 }}>
      <span className="k">{k}</span>
      <span className="v" style={{ whiteSpace: "pre-line" }}>{v}</span>
    </div>
  );
}
