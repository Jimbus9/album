import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { addDesign, catchUp, countGiven, currentDesigns, giveCard, givenCards, issuerOf, makeGiverBackup, parseGiver, planCard, publicFiles, readGiverBackup, slugOf, stampLog, startGiver, takeStamps, withdrawCard, handleFrom, type Fields, type GivenCard, type Giver, type Person, type Planned } from "./giving";
import { albumWords } from "./master";
import { postFiles } from "./relays";
import { Scanner, canScan } from "./scan";
import { NoScreenshotsNote, WordsInput } from "./setup";
import { forgetGiving, loadGiving, saveGiving } from "./store";
import type { StoredEvent } from "./engine/schema";
import { Icon, formatDate, issuerColour, npub, shortNpub } from "./ui";
import { cleanWords, newBoxKey, openBox, sealBox, wordsValid, type Box, type BoxKey, type Vault } from "./vault";

/**
 * The Give section. It is kept apart from the person's cards: its own words, its own key, its own passcode. It is
 * unlocked only while this screen is open, so leaving it, or Album locking, locks it again.
 */
const MIN_PASSCODE = 10;
const now = () => Math.floor(Date.now() / 1000);
const albumAddress = () => location.origin + location.pathname;
const why = (error: unknown) => (error as Error).message;
type Opened = { giver: Giver; key: BoxKey };

export function GiveScreen({ vault, noStorage, isAlbumPasscode, onSetUp, back }: { vault: Vault; noStorage: boolean; isAlbumPasscode: (passcode: string) => Promise<boolean>; onSetUp: (done: boolean) => void; back: () => void }) {
  const [box, setBox] = useState<Box | null | "loading" | "broken">("loading");
  const [opened, setOpened] = useState<Opened | null>(null);
  useEffect(() => {
    if (!noStorage) loadGiving().then(setBox, () => setBox("broken"));
  }, [noStorage]);
  const save = async (next: Opened) => {
    const sealed = await sealBox(next.key, next.giver);
    await saveGiving(sealed);
    setBox(sealed);
    setOpened(next);
  };

  if (noStorage) return <Message title="Give cards" back={back}>This browser gives Album nowhere to keep things, so it can't give cards here.</Message>;
  if (box === "loading") return <div className="screen"><p className="soft">Opening…</p></div>;
  if (box === "broken") return <Message title="Give cards" back={back}>Album couldn't read this section. Nothing has been changed or deleted.</Message>;
  if (opened) return <Desk giver={opened.giver} albumKeys={vault.holder.keys.map((key) => key.publicKey)} save={(giver) => save({ ...opened, giver })} lock={() => setOpened(null)} />;
  if (box === null) return <SetUp vault={vault} isAlbumPasscode={isAlbumPasscode} back={back} onDone={async (next) => { await save(next); onSetUp(true); }} />;
  return <Locked box={box} onOpen={setOpened} onForget={async () => { await forgetGiving(); setBox(null); onSetUp(false); }} />;
}

function Message({ title, back, children }: { title: string; back: () => void; children: ReactNode }) {
  return (
    <div className="screen">
      <button type="button" className="back" onClick={back}>{Icon.back()}Back</button>
      <h1 className="h1 sm">{title}</h1>
      <p className="small">{children}</p>
    </div>
  );
}
function Problem({ text }: { text: string | null }) {
  return text ? <div className="badbox" role="alert">{Icon.cross()}<span>{text}</span></div> : null;
}
function Text({ id, label, value, onChange, max, hint, long, type }: { id: string; label: string; value: string; onChange: (text: string) => void; max?: number; hint?: string; long?: boolean; type?: string }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {long ? (
        <textarea id={id} className="input" style={{ fontFamily: "inherit", fontSize: 15 }} value={value} maxLength={max} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input id={id} className="input" type={type} autoComplete={type === "password" ? "off" : undefined} value={value} maxLength={max} onChange={(event) => onChange(event.target.value)} />
      )}
      {hint && <p className="tiny soft">{hint}</p>}
    </div>
  );
}

function SetUp({ vault, isAlbumPasscode, back, onDone }: { vault: Vault; isAlbumPasscode: (passcode: string) => Promise<boolean>; back: () => void; onDone: (next: Opened) => Promise<void> }) {
  const [step, setStep] = useState<"about" | "words" | "name" | "passcode">("about");
  const [typed, setTyped] = useState("");
  const [giver, setGiver] = useState<Giver | null>(null);
  const [name, setName] = useState("");
  const [collection, setCollection] = useState("");
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const master = useRef("");
  const file = useRef<HTMLInputElement>(null);

  if (!vault.fromMaster)
    return (
      <Message title="Give cards" back={back}>
        This Album was started from its own words, not from a master set, so a separate giving key can't be made for it. Start Album again with new master words first: lock Album, tap "Forgot your passcode?", then "Start again". Cards you hold now were given to the old keys and can't move across.
      </Message>
    );
  const checkWords = () => {
    const words = cleanWords(typed);
    if (words === vault.words) return setProblem("Those are this Album's own words. Type the master words from your paper.");
    if (albumWords(words) !== vault.words) return setProblem("This Album wasn't made from those words. Check them against your paper.");
    master.current = words;
    setTyped("");
    setProblem(null);
    setStep("name");
  };
  const useName = () => {
    setGiver(startGiver(master.current, name, collection));
    master.current = "";
    setStep("passcode");
  };
  const useBackup = async (picked: File | undefined) => {
    if (!picked) return;
    if (file.current) file.current.value = "";
    try {
      setGiver(await readGiverBackup(await picked.text(), startGiver(master.current, "x", "").words));
      master.current = "";
      setProblem(null);
      setStep("passcode");
    } catch (error) {
      setProblem(why(error));
    }
  };
  const finish = async () => {
    if (pass.length < MIN_PASSCODE) return setProblem("Use at least " + MIN_PASSCODE + " characters.");
    if (pass !== again) return setProblem("The two passcodes don't match.");
    setBusy(true);
    setProblem(null);
    try {
      if (await isAlbumPasscode(pass)) setProblem("That's the passcode that opens Album. Use a different one here.");
      else return await onDone({ giver: giver!, key: await newBoxKey(pass) });
    } catch {
      setProblem("Album couldn't save this on your phone. Try again.");
    }
    setBusy(false);
  };
  return (
    <div className="screen">
      <button type="button" className="back" onClick={back}>{Icon.back()}Back</button>
      {step === "about" && (
        <>
          <h1 className="h1 sm">Give cards</h1>
          <p>Sign cards for other people, under a name you choose. Your own collection stays separate.</p>
          <div className="panel">
            <h2 className="h3">What you'll need</h2>
            <p className="small">Your 12 master words, on paper. Album makes the giving key from them, then forgets them.</p>
            <p className="small">A new passcode, just for giving cards. It locks this section even while the rest of Album is open.</p>
          </div>
          <div className="know" style={{ cursor: "default" }}>
            {Icon.info()}
            <span className="small"><strong>Know the risk.</strong> Album is a web page. Whoever controls {location.host} could change it to copy your giving key when you open this section, and sign cards as you. There's no way yet to move to a new key if that happens.</span>
          </div>
          <button type="button" className="btn" onClick={() => setStep("words")}>Continue</button>
        </>
      )}
      {step === "words" && (
        <>
          <h1 className="h1 sm">Type your master words</h1>
          <p className="small">From your paper. They're checked against this Album and never saved.</p>
          <div className="field">
            <label htmlFor="master">Master words</label>
            <WordsInput id="master" value={typed} onChange={(text) => { setTyped(text); setProblem(null); }} />
          </div>
          <Problem text={problem} />
          <button type="button" className="btn" disabled={!wordsValid(typed)} onClick={checkWords}>Continue</button>
          <NoScreenshotsNote />
        </>
      )}
      {step === "name" && (
        <>
          <h1 className="h1 sm">Who are the cards from?</h1>
          <Text id="givername" label="Name on every card" value={name} onChange={setName} max={60} />
          <Text id="collection" label="Name for the set of cards" value={collection} onChange={setCollection} max={60} hint="Leave it empty to use the same name." />
          <button type="button" className="btn" disabled={!name.trim()} onClick={useName}>Continue</button>
          <p className="small soft">Given cards before? Load your giving backup instead, so you keep the list of who has what.</p>
          <button type="button" className="btn second" onClick={() => file.current?.click()}>Load a giving backup</button>
          <input ref={file} type="file" accept=".json,application/json" className="sr" tabIndex={-1} aria-hidden="true" onChange={(event) => useBackup(event.target.files?.[0])} />
          <Problem text={problem} />
        </>
      )}
      {step === "passcode" && (
        <>
          <h1 className="h1 sm">A passcode for giving</h1>
          <p className="small">Different from the one that opens Album, and at least {MIN_PASSCODE} characters. Fingerprint and face don't open this section.</p>
          <Text id="givepass" label="Passcode" type="password" value={pass} onChange={setPass} />
          <Text id="giveagain" label="The same again" type="password" value={again} onChange={setAgain} />
          <Problem text={problem} />
          <button type="button" className="btn" disabled={busy || !pass || !again} onClick={finish}>{busy ? "Locking…" : "Finish"}</button>
        </>
      )}
    </div>
  );
}

function Locked({ box, onOpen, onForget }: { box: Box; onOpen: (opened: Opened) => void; onForget: () => Promise<void> }) {
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [forgot, setForgot] = useState(false);
  const open = async (event: FormEvent) => {
    event.preventDefault();
    if (!pass || busy) return;
    setBusy(true);
    try {
      const { key, plain } = await openBox(box, pass);
      onOpen({ key, giver: parseGiver(plain) });
    } catch {
      setProblem("That passcode doesn't open this section.");
      setBusy(false);
    }
  };
  return (
    <div className="screen">
      <h1 className="h1 sm">Give cards</h1>
      <p className="small">This section has its own passcode, and locks when you leave it.</p>
      <form className="stack" onSubmit={open}>
        <Text id="giveopen" label="Giving passcode" type="password" value={pass} onChange={(text) => { setPass(text); setProblem(null); }} />
        <Problem text={problem} />
        <button type="submit" className="btn" disabled={busy || !pass}>{busy ? "Opening…" : "Open"}</button>
      </form>
      {!forgot ? (
        <button type="button" className="btn danger" style={{ color: "#16181D" }} onClick={() => setForgot(true)}>Forgot this passcode?</button>
      ) : (
        <div className="badbox" style={{ flexDirection: "column" }}>
          <strong>Remove this section and set it up again?</strong>
          <span>Your master words bring back the key. The list of who has which card comes back only from a giving backup. Your own cards aren't touched.</span>
          <div className="row">
            <button type="button" className="btn small" style={{ background: "#A3111D" }} onClick={onForget}>Remove it</button>
            <button type="button" className="btn small second" onClick={() => setForgot(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

type Page = { name: "home" } | { name: "design"; from?: StoredEvent } | { name: "give"; definition: StoredEvent } | { name: "given"; id: string; fresh: boolean };
const detailsOf = (definition: StoredEvent) => JSON.parse(definition.content) as Fields & { criteriaVersion: string; collection: string };

function Desk({ giver, albumKeys, save, lock }: { giver: Giver; albumKeys: string[]; save: (giver: Giver) => Promise<void>; lock: () => void }) {
  const [page, setPage] = useState<Page>({ name: "home" });
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(giver);
  const keep = async (next: Giver) => {
    await save(next);
    latest.current = next;
  };
  const show = (next: Page) => {
    setPage(next);
    setNotice(null);
    window.scrollTo(0, 0);
  };
  /** Posts whatever Nostr doesn't have, after getting any date stamps that are ready. Everything is already saved here. */
  const post = async (): Promise<string> => {
    const { log, waiting, problem } = await stampLog(latest.current);
    if (log !== latest.current.log) await keep(takeStamps(latest.current, log));
    const files = publicFiles(latest.current);
    if (!files) return "No cards have been given yet, so there's nothing to post.";
    const results = await postFiles(files);
    const good = results.filter((item) => item.ok).length;
    return [
      good > 0 ? good + " of " + results.length + " Nostr servers have the whole public log." : "No Nostr server has the whole public log yet. Everything is safe here. Tap Update the public log later.",
      problem ? "Date stamping didn't finish. Update the log later to try again." : waiting ? "The date stamp takes some hours. Update the log tomorrow to finish it." : "",
    ].join(" ").trim();
  };
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (error) {
      setNotice(why(error));
    }
    setBusy(false);
  };
  const cards = givenCards(giver, albumAddress());
  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(npub(issuerOf(giver)));
      setNotice("Copied.");
    } catch {
      setNotice("Album couldn't copy. Press and hold the key to copy it.");
    }
  };
  const backup = async () => {
    const url = URL.createObjectURL(new Blob([await makeGiverBackup(latest.current)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "album-giving-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    await keep({ ...latest.current, unsaved: 0 });
  };
  const note = notice && <div className="notice" role="status">{notice}</div>;

  if (page.name === "design")
    return <DesignForm from={page.from} giver={giver} cancel={() => show({ name: "home" })} onSign={async (fields) => { await keep(addDesign(latest.current, fields, now())); show({ name: "home" }); }} />;
  if (page.name === "give")
    return (
      <GiveForm
        definition={page.definition}
        issuer={giver.name}
        cancel={() => show({ name: "home" })}
        check={(person) => planCard(latest.current, page.definition, person, albumKeys)}
        onSign={async (plan) => {
          const current = await catchUp(latest.current, now());
          if (current !== latest.current) await keep(current);
          const next = giveCard(latest.current, page.definition, planCard(latest.current, page.definition, plan, albumKeys), now());
          await keep(next.giver);
          show({ name: "given", id: next.id, fresh: true });
          run(post);
        }}
      />
    );
  const card = page.name === "given" ? cards.find((item) => item.id === page.id) : undefined;
  if (page.name === "given" && card)
    return (
      <GivenScreen
        key={card.id} card={card} fresh={page.fresh} busy={busy} note={note} back={() => show({ name: "home" })}
        withdraw={() => run(async () => {
          const current = await catchUp(latest.current, now());
          await keep(withdrawCard(current, card.id, now()));
          return "Withdrawn. " + (await post());
        })}
      />
    );

  const kinds = currentDesigns(giver.designs);
  return (
    <div className="screen" style={{ gap: 22 }}>
      <div className="between" style={{ alignItems: "center" }}>
        <h1 className="h1 sm">{giver.name}</h1>
        <button type="button" className="btn small second" onClick={lock}>Lock</button>
      </div>
      {note}
      {giver.unsaved > 0 && (
        <div className="know" style={{ cursor: "default", alignItems: "center" }}>
          {Icon.info()}
          <span className="small grow">{giver.unsaved === 1 ? "One change isn't" : giver.unsaved + " changes aren't"} in a backup. Your words can't bring back who has which card.</span>
          <button type="button" className="btn small" style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={backup}>Back up</button>
        </div>
      )}
      <section className="stack">
        <h2 className="h3">Cards you can give</h2>
        {kinds.length === 0 && <p className="small">None yet. Make one first: its name, what it is, and how someone earns it.</p>}
        {kinds.map((definition) => {
          const { title, criteriaVersion } = detailsOf(definition);
          return (
            <div key={definition.id} className="listrow">
              <span className="swatch" style={{ background: issuerColour(definition.pubkey) }} aria-hidden="true" />
              <div className="col grow" style={{ gap: 2 }}>
                <span style={{ fontSize: 15, fontWeight: 600 }}>{title}</span>
                <span className="tiny soft">{countGiven(giver, definition)} given{criteriaVersion !== "1" && ", version " + criteriaVersion}</span>
              </div>
              <button type="button" className="btn small second" aria-label={"Change " + title} onClick={() => show({ name: "design", from: definition })}>Change</button>
              <button type="button" className="btn small" aria-label={"Give " + title} onClick={() => show({ name: "give", definition })}>Give</button>
            </div>
          );
        })}
        <button type="button" className="btn second" onClick={() => show({ name: "design" })}>{Icon.plus()}Make a new card</button>
      </section>
      <section className="stack">
        <h2 className="h3">Cards you've given</h2>
        {cards.length === 0 && <p className="small">None from this phone yet.</p>}
        {cards.map((item) => (
          <button key={item.id} type="button" className="listrow" style={{ background: "none", border: "none", borderBottom: "1px solid var(--rule)", padding: 0, textAlign: "left", cursor: "pointer" }} onClick={() => show({ name: "given", id: item.id, fresh: false })}>
            <span className="col grow" style={{ gap: 2 }}>
              <span style={{ fontSize: 15, fontWeight: 600 }}>{item.title}{item.withdrawn && " (withdrawn)"}</span>
              <span className="tiny soft">{item.claim} · {formatDate(item.at)}</span>
            </span>
            {Icon.chevron()}
          </button>
        ))}
      </section>
      <section className="panel">
        <h2 className="h3">Your public key</h2>
        <p className="small">Put this where people already know you. It's how anyone tells your cards from a copycat's.</p>
        <div className="row" style={{ gap: 8 }}>
          <code className="code">{npub(issuerOf(giver))}</code>
          <button type="button" className="btn small second" onClick={copyKey}>Copy</button>
        </div>
      </section>
      <section className="panel">
        <h2 className="h3">The public log</h2>
        <p className="small">Every card you give is counted on a public log on Nostr, without saying who has it. Servers can drop old posts, so update it now and then.</p>
        <button type="button" className="btn second" disabled={busy} onClick={() => run(async () => { await keep(await catchUp(latest.current, now())); return post(); })}>{busy ? "Working…" : "Update the public log"}</button>
      </section>
      <section className="panel">
        <h2 className="h3">Back up this section</h2>
        <p className="small">One file with your cards and who has them, locked so only your master words open it. Keep it somewhere other than this phone.</p>
        <button type="button" className="btn second" onClick={backup}>Save a giving backup</button>
      </section>
    </div>
  );
}

function DesignForm({ from, giver, cancel, onSign }: { from?: StoredEvent; giver: Giver; cancel: () => void; onSign: (fields: Fields) => Promise<void> }) {
  const old = from && detailsOf(from);
  const [title, setTitle] = useState(old?.title ?? "");
  const [description, setDescription] = useState(old?.description ?? "");
  const [criteria, setCriteria] = useState(old?.criteria ?? "");
  const [category, setCategory] = useState<Fields["category"]>(old?.category ?? "credential");
  const [problem, setProblem] = useState<string | null>(null);
  const taken = !from && giver.designs.some((item) => slugOf(item) === handleFrom(title));
  const sign = async () => {
    try {
      await onSign({ title: title.trim(), description: description.trim(), criteria: criteria.trim(), category });
    } catch (error) {
      setProblem(why(error));
    }
  };
  return (
    <div className="screen">
      <button type="button" className="back" onClick={cancel}>{Icon.back()}Back</button>
      <h1 className="h1 sm">{old ? "Change " + old.title : "Make a new card"}</h1>
      {old ? <p className="small">This makes a new version. Cards already given keep the old one.</p> : <Text id="title" label="The card's name" value={title} onChange={setTitle} max={80} />}
      <Text id="description" label="What the card is" long value={description} onChange={setDescription} max={600} />
      <Text id="criteria" label="How someone earns it" long value={criteria} onChange={setCriteria} max={1200} hint="Everyone who sees the card can read this." />
      <div className="field">
        <span style={{ fontSize: 14, fontWeight: 600 }}>What kind of card?</span>
        <div className="toggle" style={{ alignSelf: "flex-start" }}>
          <button type="button" aria-pressed={category === "credential"} onClick={() => setCategory("credential")}>Achievement</button>
          <button type="button" aria-pressed={category === "collectible"} onClick={() => setCategory("collectible")}>Just to own</button>
        </div>
      </div>
      {taken && <p className="small" style={{ color: "#A3111D" }}>You already have a card with that name. Go back and change that one.</p>}
      <Problem text={problem} />
      <button type="button" className="btn" disabled={taken || !title.trim() || !description.trim() || !criteria.trim()} onClick={sign}>Sign this card</button>
      <p className="small soft">Nobody sees it until you give one.</p>
    </div>
  );
}

function GiveForm({ definition, issuer, cancel, check, onSign }: { definition: StoredEvent; issuer: string; cancel: () => void; check: (person: Person) => Planned; onSign: (plan: Planned) => Promise<void> }) {
  const { title, criteria } = detailsOf(definition);
  const [holder, setHolder] = useState("");
  const [claim, setClaim] = useState("");
  const [plan, setPlan] = useState<Planned | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const review = () => {
    try {
      setPlan(check({ holder, claim }));
      setProblem(null);
    } catch (error) {
      setProblem(why(error));
    }
  };
  const sign = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await onSign(plan!);
    } catch (error) {
      setProblem(why(error));
      setBusy(false);
    }
  };
  if (plan)
    return (
      <div className="screen">
        <h1 className="h1 sm">Sign this card?</h1>
        <div className="panel facts">
          <div className="col" style={{ gap: 4 }}><span className="k">Card</span><span className="v" style={{ fontWeight: 600 }}>{title}</span></div>
          <div className="col" style={{ gap: 4 }}><span className="k">It will say</span><span className="v">{plan.claim}</span></div>
          <div className="col" style={{ gap: 4 }}><span className="k">Signed by</span><span className="v">{issuer}</span></div>
          <div className="col" style={{ gap: 4 }}><span className="k">To the card key</span><span className="mono">{shortNpub(plan.holder)}</span></div>
          <div className="col" style={{ gap: 4 }}><span className="k">Earned by</span><span className="v">{criteria}</span></div>
        </div>
        {plan.self && (
          <div className="know" style={{ cursor: "default" }}>
            {Icon.info()}
            <span className="small"><strong>This is to your own Album.</strong> The card will say it's self-certified, to everyone who sees it.</span>
          </div>
        )}
        <p className="small">You can withdraw a card later, but you can't take it off the public log. The log shows that a {title} card was given, not to whom.</p>
        <Problem text={problem} />
        <button type="button" className="btn" disabled={busy} onClick={sign}>{busy ? "Checking your log, then signing…" : "Sign and give it"}</button>
        <button type="button" className="btn second" disabled={busy} onClick={() => setPlan(null)}>Go back</button>
      </div>
    );
  return (
    <div className="screen">
      <button type="button" className="back" onClick={cancel}>{Icon.back()}Back</button>
      <h1 className="h1 sm">Give {title}</h1>
      <p className="small">Ask them to open Album, tap Add, make a key for you, and send you the key.</p>
      {scanning ? (
        <Scanner onRead={(text) => { setHolder(text); setScanning(false); }} onClose={() => setScanning(false)} />
      ) : (
        <>
          <Text id="holder" label="Their card key" value={holder} onChange={(text) => { setHolder(text); setProblem(null); }} hint="It starts with npub1." />
          {canScan() && <button type="button" className="btn second" onClick={() => setScanning(true)}>{Icon.qr()}Scan it instead</button>}
        </>
      )}
      <Text id="claim" label="What the card says about them" long value={claim} onChange={setClaim} max={600} hint="Anyone they show the card to can read this." />
      <Problem text={problem} />
      <button type="button" className="btn" disabled={!holder.trim() || !claim.trim()} onClick={review}>Look it over</button>
    </div>
  );
}

function GivenScreen({ card, fresh, busy, note, back, withdraw }: { card: GivenCard; fresh: boolean; busy: boolean; note: ReactNode; back: () => void; withdraw: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(card.link);
      setCopied("Link copied. Send it to them privately.");
    } catch {
      setCopied("Album couldn't copy it.");
    }
  };
  const share = () => navigator.share({ text: card.link }).catch(() => undefined);
  return (
    <div className="screen">
      <button type="button" className="back" onClick={back}>{Icon.back()}Back</button>
      <h1 className="h1 sm">{fresh ? "Signed. Now send it." : card.title}</h1>
      {fresh && busy && <p className="small soft" role="status">Posting to the public log…</p>}
      {note}
      <div className="panel facts">
        <div className="col" style={{ gap: 4 }}><span className="k">Card</span><span className="v" style={{ fontWeight: 600 }}>{card.title}{card.withdrawn && " (withdrawn)"}</span></div>
        <div className="col" style={{ gap: 4 }}><span className="k">It says</span><span className="v">{card.claim}</span></div>
        <div className="col" style={{ gap: 4 }}><span className="k">To the card key</span><span className="mono">{shortNpub(card.holder)}</span></div>
        <div className="col" style={{ gap: 4 }}><span className="k">Given</span><span className="v">{formatDate(card.at)}</span></div>
      </div>
      {!card.withdrawn && (
        <>
          <p className="small">The link carries the whole card. Send it only to them.</p>
          {"share" in navigator && <button type="button" className="btn" onClick={share}>Send the link</button>}
          <button type="button" className={"share" in navigator ? "btn second" : "btn"} onClick={copy}>Copy the link</button>
          {copied && <p className="small" role="status">{copied}</p>}
          {!confirm ? (
            <button type="button" className="btn danger" onClick={() => setConfirm(true)}>Withdraw this card</button>
          ) : (
            <div className="badbox" style={{ flexDirection: "column" }}>
              <strong>Withdraw it?</strong>
              <span>Anyone who checks the card will see it was withdrawn. It stays on the log, and you can't undo this.</span>
              <div className="row">
                <button type="button" className="btn small" style={{ background: "#A3111D" }} disabled={busy} onClick={withdraw}>{busy ? "Withdrawing…" : "Withdraw"}</button>
                <button type="button" className="btn small second" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
