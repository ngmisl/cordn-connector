// The whole path with nothing faked but the relay: a real Cordn server, the official client as the
// channel's admin, a real git repository, and the built connector as the bot. Everything stays on this
// computer, except that --github also reads the commits of awesome-blood from GitHub.
//
//   node e2e/e2e.mjs PATH_TO_CONNECTOR PATH_TO_CORDN_CHECKOUT [--github]
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startRelay } from "./relay.mjs";

const [connector, cordn] = process.argv.slice(2, 4).map((p) => resolve(p));
const github = process.argv.includes("--github");
const need = createRequire(join(cordn, "packages/server/package.json"));
const { getPublicKey, nip19 } = need("nostr-tools");
const { bech32 } = need("@scure/base");
const client = resolve("node_modules/.bin/cordn");
const dir = mkdtempSync(join(tmpdir(), "cordn-e2e-"));

let failed = 0;
function expect(what, ok, seen) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) { failed += 1; console.log(`     got: ${JSON.stringify(seen)}`); }
}

function run(program, args, env = {}, input = "") {
  return new Promise((done) => {
    const child = execFile(program, args, { env: { ...process.env, ...env }, timeout: 60_000 }, (error, stdout, stderr) =>
      done({ code: error ? (error.code ?? 1) : 0, out: stdout + stderr }));
    child.stdin.end(input);
  });
}

const relay = await startRelay();
const serverKey = randomBytes(32);
const server = spawn(process.execPath, ["packages/server/src/main.ts"], {
  cwd: cordn,
  env: { ...process.env, CORDN_SERVER_PRIVATE_KEY: serverKey.toString("hex"), CORDN_RELAY_URLS: relay.url, CORDN_STORAGE_BACKEND: "memory" },
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

try {
  for (let i = 0; i < 100 && !serverLog.includes("coordinator server connected"); i++) await new Promise((r) => setTimeout(r, 100));
  if (!serverLog.includes("coordinator server connected")) throw new Error(`the Cordn server did not start:\n${serverLog.slice(-2000)}`);

  const serverPub = getPublicKey(serverKey);
  const admin = async (command) => {
    const r = await run(client, ["--state-file", join(dir, "admin.json"), "--server-pubkey", serverPub, "--relay", relay.url, "--command", command]);
    if (r.code !== 0) throw new Error(`admin: ${command}: ${r.out}`);
    return r.out;
  };
  await admin("gen-kp me");
  await admin('create-group room me --name "Test channel"');
  const gid = /^groupId=(\S+)/m.exec(await admin("group-info room"))[1];

  const bytes = (s) => Buffer.from(s, "utf8");
  const part = (kind, value) => Buffer.concat([Buffer.from([kind, value.length]), value]);
  const link = bech32.encode("cordn", bech32.toWords(Buffer.concat([part(2, bytes(relay.url)), part(1, Buffer.from(serverPub, "hex")), part(0, bytes(gid))])), 5000);

  const botKey = randomBytes(32);
  const botPub = getPublicKey(botKey);
  const nsec = nip19.nsecEncode(botKey);
  const bot = join(dir, "bot");
  let log = "";
  const connect = async (...args) => {
    // connect("once") or, with extra settings, connect(["once"], { NAME: "value" })
    const [words, extra] = Array.isArray(args[0]) ? args : [args, {}];
    const r = await run(connector, words, { ...extra, CORDN_NSEC: nsec, CORDN_LINK: `https://example.com/#${link}?m=abc`, CONNECTOR_DIR: bot, CORDN_BIN: client });
    log += r.out;
    return r;
  };
  const approve = async () => {
    const asks = await admin("fetch-join-requests room");
    expect("the admin sees the bot's join request", asks.includes(botPub), asks);
    await admin(`add-member room ${/kp_ref=(\S+)/.exec(asks)[1]}`);
  };

  let r = await connect("post", "too early");
  expect("outside the channel it asks to join and posts nothing", r.code === 1 && r.out.includes(nip19.npubEncode(botPub)) && r.out.includes("not in the channel yet"), r);
  r = await connect("post", "too early");
  expect("it does not ask twice", r.code === 1 && r.out.includes("Waiting for an admin"), r);
  await approve();

  const text = 'Line "one" with a \\ and \'quotes\'\n• line two 🔴 $HOME `id`';
  r = await connect("post", text);
  expect("once approved, it posts", r.code === 0, r);
  let seen = await admin("messages room");
  expect("the post arrives exactly as written", seen.includes(text), seen);
  expect("nothing else was posted", !seen.includes("too early"), seen);

  // Someone joins and the encryption keys change while the bot is not running.
  await run(client, ["--state-file", join(dir, "guest.json"), "--server-pubkey", serverPub, "--relay", relay.url, "--command", "gen-kp g"]);
  const guest = /stablePubkey: (\w+)/.exec((await run(client, ["--state-file", join(dir, "guest.json"), "--server-pubkey", serverPub, "--relay", relay.url, "--command", "status"])).out)[1];
  await admin(`add-member room ${guest}`);
  await admin('send-to room "welcome, guest"');
  r = await connect("post", "after a change of members");
  seen = await admin("messages room");
  expect("it catches up after a change of members", r.code === 0 && seen.includes("after a change of members"), [r, seen]);

  // Changes land on the branch, one of them as a merged pull request with two commits of its own.
  const work = join(dir, "git/ngmisl/awesome-blood");
  mkdirSync(work, { recursive: true });
  const git = async (...args) => {
    const g = await run("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
    if (g.code !== 0) throw new Error(`git ${args}: ${g.out}`);
    return g.out.trim();
  };
  const change = (title) => git("commit", "-q", "--allow-empty", "-m", title);
  // Sends git to that folder instead of github.com.
  const local = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${join(dir, "git")}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" };
  const check = (...args) => connect(["once", ...args], local);
  const posts = async () => (await admin("messages room")).split("🔴 Awesome Blood updated").slice(1).map((t) => t.split("\n[")[0].trim());

  await git("init", "-q", "-b", "master");
  await change("Start");
  r = await check();
  expect("the first check posts nothing", r.code === 0 && r.out.includes("Starting now") && (await posts()).length === 0, r);
  await change('Add "quotes" & $HOME');
  await git("checkout", "-q", "-b", "pr");
  await change("wip 1");
  await change("wip 2");
  await git("checkout", "-q", "master");
  await git("merge", "-q", "--no-ff", "-m", "Merge pull request #7 from ada/regex\n\nAdd a regex library", "pr");
  r = await check();
  seen = await posts();
  expect("it posts what landed, and a merge once", r.code === 0 && seen.length === 1 && seen[0].startsWith(', 2 changes:\n• Add "quotes" & $HOME\n• Add a regex library\nhttps://github.com/ngmisl/awesome-blood/compare/'), [r, seen]);
  r = await check();
  expect("it posts it once", r.code === 0 && (await posts()).length === 1, r);
  await git("checkout", "-q", "--orphan", "new");
  await change("Fresh start");
  await git("branch", "-q", "-M", "master");
  r = await check();
  seen = await posts();
  expect("a rewritten history gives one short post", r.code === 0 && seen.length === 2 && seen[1].startsWith(": Fresh start, and more\n"), [r, seen]);
  await git("branch", "-q", "-m", "gone");
  r = await check();
  expect("a missing branch is explained", r.code === 1 && r.out.includes("couldn't find remote ref"), r);

  if (github) {
    r = await connect("preview", "--since", "aa24157");
    expect("it reads the real awesome-blood from GitHub", r.code === 0 && /updated, \d+ changes:\n• Add blood-browser\n/.test(r.out), r);
  }

  await admin(`remove-member room ${botPub}`);
  let asked = false;
  for (let i = 0; i < 2 && !asked; i++) {
    r = await connect("post", "after removal");
    asked = r.out.includes("asked to join");
  }
  expect("after a removal it asks to join again", r.code === 1 && asked, r);
  await approve();
  r = await connect("post", "I am back");
  seen = await admin("messages room");
  expect("approved again, it posts again", r.code === 0 && seen.includes("I am back") && !seen.includes("after removal"), [r, seen]);

  // The bot's folder is lost. The server still holds the invitation that belonged to it.
  rmSync(bot, { recursive: true });
  r = await connect("post", "with a new folder");
  expect("without its folder it asks to join again", r.code === 1 && r.out.includes("asked to join"), r);
  await approve();
  r = await connect("post", "same key, new folder");
  seen = await admin("messages room");
  expect("approved with a new folder, it posts", r.code === 0 && seen.includes("same key, new folder"), [r, seen]);

  // The key must not be readable anywhere: not in the output, and not in a file.
  const secrets = [nsec, botKey.toString("hex")];
  const files = readdirSync(bot, { recursive: true }).map((f) => join(bot, f)).filter((f) => statSync(f).isFile());
  expect("the key is in no output and in no file", !secrets.some((s) => log.includes(s) || files.some((f) => readFileSync(f, "latin1").includes(s))));
  expect("only this user can read the bot's folder", (statSync(bot).mode & 0o077) === 0, statSync(bot).mode);

  const other = await run(connector, ["post", "x"], { CORDN_NSEC: nip19.nsecEncode(randomBytes(32)), CORDN_LINK: link, CONNECTOR_DIR: bot, CORDN_BIN: client });
  expect("a different key is refused for the same folder", other.code === 1 && other.out.includes("CORDN_NSEC is not the key"), other);
} finally {
  server.kill();
  relay.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
