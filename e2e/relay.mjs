// The smallest Nostr relay that does the job (NIP-01), for tests on this computer only.
// It checks no signatures and forgets everything when it stops.
import { WebSocketServer } from "ws";

function matches(filter, event) {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since && event.created_at < filter.since) return false;
  if (filter.until && event.created_at > filter.until) return false;
  return Object.entries(filter).every(([name, values]) =>
    !name.startsWith("#") || event.tags.some(([tag, value]) => tag === name.slice(1) && values.includes(value)));
}

export async function startRelay() {
  const events = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((ready) => wss.once("listening", ready));
  wss.on("connection", (socket) => {
    socket.subscriptions = new Map();
    const send = (...message) => socket.send(JSON.stringify(message));
    socket.on("message", (data) => {
      const [type, id, ...filters] = JSON.parse(data);
      if (type === "EVENT") {
        events.push(id);
        send("OK", id.id, true, "");
        for (const peer of wss.clients)
          for (const [name, wanted] of peer.subscriptions ?? [])
            if (wanted.some((f) => matches(f, id))) peer.send(JSON.stringify(["EVENT", name, id]));
      } else if (type === "REQ") {
        socket.subscriptions.set(id, filters);
        for (const event of events) if (filters.some((f) => matches(f, event))) send("EVENT", id, event);
        send("EOSE", id);
      } else if (type === "CLOSE") socket.subscriptions.delete(id);
    });
  });
  return { url: `ws://127.0.0.1:${wss.address().port}`, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
