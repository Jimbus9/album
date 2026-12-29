/** The page that goes beside the public files. No scripts, and nothing loaded from anywhere. */
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const day = (seconds) => new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function renderPage({ name, npub, cards, total, entries, last, now }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Cards given by ${escape(name)}</title>
<style>
body{font:17px/1.5 system-ui,sans-serif;max-width:42rem;margin:0 auto;padding:2rem 1.25rem;color:#1b1b1b;background:#faf8f3}
h1{font-size:1.9rem;line-height:1.2}h2{font-size:1.2rem;margin:0}
code{overflow-wrap:anywhere;font-size:.9rem}
section{background:#fff;border:1px solid #ddd8cc;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0}
.count{font-weight:600}.soft{color:#5c5a54;font-size:.95rem}.lines{white-space:pre-line}
</style>
</head>
<body>
<h1>Cards given by ${escape(name)}</h1>
<p>${total} ${total === 1 ? "card" : "cards"} given, last on ${day(last)}. Who was given them isn't listed.</p>
<p>Issuer's key:<br><code>${escape(npub)}</code></p>
${cards
  .map(
    (card) => `<section>
<h2>${escape(card.title)}</h2>
<p class="count">${card.given} given${card.withdrawn ? ", " + card.withdrawn + " since withdrawn" : ""}</p>
<p class="lines">${escape(card.description)}</p>
<p class="soft lines">How it's earned: ${escape(card.criteria)}</p>
<p class="soft">Version ${escape(card.criteriaVersion)}</p>
</section>`,
  )
  .join("\n")}
<h2>Check a card you hold</h2>
<p>In Album, open the card, turn it to the back and tap Check with the issuer. Or save these two files and add each to Album the way you add a card.</p>
<ul>
<li><a href="issuing-log.json" download>Issuing log</a>: every card given, in ${entries} signed ${entries === 1 ? "entry" : "entries"}</li>
<li><a href="withdrawn.json" download>Withdrawn cards</a></li>
</ul>
<p class="soft">This page is only a summary, and whoever runs this site could change it. The files are signed by the issuer's key, and Album checks them. The signed <a href="cards.json" download>card designs</a> are here too.</p>
<p class="soft">Page made ${day(now)}.</p>
</body>
</html>
`;
}
