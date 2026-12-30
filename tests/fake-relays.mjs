/** A relay in memory: small pages, and only the newest of each addressable event, as real ones do. */
export function relays(stores, { refuse = false } = {}) {
  return class extends EventTarget {
    constructor(url) {
      super();
      this.store = stores[url];
      setTimeout(() => this.dispatchEvent(new Event(this.store ? "open" : "error")));
    }
    say(...message) {
      setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })));
    }
    send(text) {
      const [type, a, filter] = JSON.parse(text);
      if (type === "EVENT") {
        if (refuse) return this.say("OK", a.id, false, "blocked: no");
        const handle = (event) => (event.kind >= 30000 ? event.kind + event.pubkey + event.tags[0][1] : event.id);
        const old = this.store.findIndex((event) => handle(event) === handle(a));
        if (old >= 0) this.store.splice(old, 1);
        this.store.push(a);
        this.say("OK", a.id, true, "");
      } else if (type === "REQ") {
        const match = this.store
          .filter((e) => filter.kinds.includes(e.kind) && (!filter.authors || filter.authors.includes(e.pubkey)) && (!filter["#e"] || filter["#e"].includes(e.tags[0][1])) && e.created_at <= (filter.until ?? Infinity))
          .sort((x, y) => y.created_at - x.created_at);
        for (const event of match.slice(0, 3)) this.say("EVENT", a, event);
        this.say("EOSE", a);
      }
    }
    close() {}
  };
}
