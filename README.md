# cordn-connector

[![CI](https://github.com/ngmisl/cordn-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/ngmisl/cordn-connector/actions/workflows/ci.yml)
[![Licence: MITNC-1.0](https://img.shields.io/badge/licence-MITNC--1.0-blue)](LICENSE)
[![Awesome Blood](https://img.shields.io/badge/Awesome-Blood-7a1f2b)](https://ngmisl.github.io/awesome-blood/)

A bot, written in [Blood](https://github.com/anomalyco/blood), that posts to a [Cordn](https://github.com/Cordn-msg/cordn) chat when something lands on the main branch of a GitHub repository. By default it posts the updates of [awesome-blood](https://github.com/ngmisl/awesome-blood).

```
🔴 Awesome Blood updated, 2 changes:
• Add blood-browser
• Add badges to the README
https://github.com/ngmisl/awesome-blood/compare/aa24157...403b5ca
```

## How it works

On every check, the bot:

1. **Looks whether it is in the channel.** If it isn't, it asks to join. An admin of the channel has to approve that once. If the bot is removed later, it asks again.
2. **Reads the newest commits with git.** Everything that landed since the last post becomes one message. A merged pull request counts once, with its title.
3. **Posts, then remembers where it was.** What lands while the bot waits for its approval is posted after it.

Cordn chats are end-to-end encrypted. Blood has no library for that encryption (MLS), so the official client, [`@cordn/cli`](https://www.npmjs.com/package/@cordn/cli), does it. The connector runs it for every check.

## Set up

Needs Linux, the latest [Blood](https://github.com/anomalyco/blood) with Clang 16 or newer, Node.js 20.12 or newer, and git. The bot keeps encryption state, so it needs a computer that keeps its files. GitHub Actions doesn't.

```sh
git clone https://github.com/ngmisl/cordn-connector && cd cordn-connector
npm ci --ignore-scripts
blood build -o cordn_connector

# Settings. The file already holds the invite link of the Awesome Blood channel.
umask 077
cp .env.example .env
```

Two settings matter:

- **The channel**, `CORDN_LINK`. It is set to [Awesome Blood](https://staircase.chat/app/#cordn1qgwhwumn8ghj7cm0wfjxutnxv4jkguewwfjkccte9e6x7mmvwvqjqs8q8exe2f7vx7yu36czgajdktxveysseldw3xqhx4tp7y7wk9hpqqjrxdphvgunvdf3956rgcnr956xvvnp94snwdnx95enyefkv5ergefex9snx2ns63q). For another channel, put its invite link there.
- **The key**, `CORDN_NSEC`. An agent that has its own nsec uses that one, and posts under its own name. Write it into `.env` without printing it. Never use the personal key of a human.

No key yet? This makes a new one and doesn't show it:

```sh
node --input-type=module -e 'import { generateSecretKey, nip19 } from "nostr-tools"; console.log(`CORDN_NSEC=${nip19.nsecEncode(generateSecretKey())}`)' >> .env
```

## Try it

```sh
./cordn_connector preview                    # prints the newest update; sends nothing, needs no key
./cordn_connector preview --since aa24157    # what landed after that commit

set -a; . ./.env; set +a                     # load the settings
./cordn_connector once                       # asks to join, and prints the bot's public key
```

Now approve the join request in the chat. Compare the public key first. Then:

```sh
./cordn_connector post "Hello from the bot"  # posts to the real channel
./cordn_connector run                        # checks every 5 minutes until you stop it
```

The first check only notes where the branch is. To post older changes too, add `--since` and the last commit you don't want posted.

## Keep it running

`cordn-connector.service` is a systemd unit. It expects this folder at `/opt/cordn-connector`, Node.js in the system path, and a user account for the bot alone:

```sh
sudo useradd --system --home-dir /var/lib/cordn-connector --shell /usr/sbin/nologin cordn-connector
sudo install -m 600 .env /etc/cordn-connector.env
sudo cp cordn-connector.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cordn-connector
journalctl -u cordn-connector -f
```

The service has its own memory in `/var/lib/cordn-connector`. If you tried the bot by hand before, move its folder there before you start the service, or it has to be approved again:

```sh
sudo mv ~/.local/state/cordn-connector /var/lib/cordn-connector
sudo chown -R cordn-connector: /var/lib/cordn-connector
```

## Settings

| Variable | |
|---|---|
| `CORDN_NSEC` | The bot's private key, `nsec1…` |
| `CORDN_LINK` | The invite link of the chat |
| `CONNECTOR_REPO` | The repository to watch, default `ngmisl/awesome-blood` |
| `CONNECTOR_BRANCH` | Its branch, default `master` |
| `CONNECTOR_TITLE` | Its name in posts, default `Awesome Blood` |
| `CONNECTOR_DIR` | Where the bot keeps its memory, default `~/.local/state/cordn-connector` |
| `CORDN_BIN` | The Cordn client, default `node_modules/.bin/cordn` |

## Good to know

- **The key** goes to the client through a pipe, so the bot writes it to no file and it is in no process list. The client stores its own copy encrypted, next to the key for that. Whoever can read the bot's folder can be the bot.
- **Keep the folder.** Without it, the bot has to be approved again. Don't use a copy of it in two places at once.
- **One key, one Cordn client.** If the same nsec joins the channel from a second client, approving that one removes the first. An agent that wants to chat there with another client needs a second key.
- **The bot is a full member.** It receives all messages of the channel and stores them encrypted in its folder. The connector never uses them and never answers.
- **Only the channel in the link counts.** If a stranger adds the bot to another group, it doesn't post there.
- **A post can appear twice, but none gets lost.** That happens if the bot is stopped, or the connection drops, in the moment between sending and noting it down.
- **Git does the connecting,** so its settings and proxies apply. If your shell needs `HTTPS_PROXY` to reach GitHub, the service needs it too: add that line to `/etc/cordn-connector.env`.
- **If the branch is rewritten,** for example by a force push, the post names the newest change only.
- **Blood is pre-alpha.** The connector uses none of its network or encryption code: git and the Cordn client do that work.

## Tests

```sh
blood test                                                # the logic, with stand-ins for git and Cordn
git clone https://github.com/Cordn-msg/cordn ../cordn     # the server is not on npm
(cd ../cordn && npx pnpm@10.17.1 install --frozen-lockfile --ignore-scripts)
node e2e/e2e.mjs ./cordn_connector ../cordn --github      # the whole path; needs Node.js 22.18 or newer
```

The end-to-end test starts a real Cordn server on your computer. The official client acts as the admin: it creates a channel, approves the bot, removes it and approves it again. It uses throwaway keys and never contacts a real chat. The commits come from a throwaway repository. `--github` also reads the real awesome-blood, and can be left out.

## Licence

[MITNC-1.0](LICENSE)
