# T-Minus Cue Dispatcher

[![npm version](https://img.shields.io/npm/v/@superinstance/tminus-dispatcher)](https://www.npmjs.com/package/@superinstance/tminus-dispatcher)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> The temporal heartbeat of the Symphony of Shells.

A lightweight HTTP/WebSocket timing service for distributed cognitive agent orchestration. Instead of "do A then B then C", agents receive **t-minus cues** at temporal offsets so they can prepare context, resonate in parallel, and fire at the right moment.

**What runs:** the dispatcher in `src/` (registration, phase groups, t-minus cues, phase advance, REST status) and the simulation in `tests/`. State lives in memory and is gone on restart.
**What is a sketch:** `timbre`, `frequency`, `latency_ms` and `context_depth` are stored with each agent, but the scheduler does not use them yet.
**What is an essay:** [AGENT.md](./AGENT.md) and the ensign's journal in `memory/`.

## How It Works

```
t-minus(shell_id, n_beats, phase_group)
```

- **Positive n**: Countdown cue — agent acts `n` beats from now
- **Zero n**: Immediate cue — agent acts NOW (skips countdown: it gets `PRIMED` and no `CUED`)
- **Negative n**: Pre-cue — agent is told it started `n` beats ago (instant PRIMED)

1 **cognitive beat** = 500ms (`TICK_MS` in `src/constants.js`). The clock ticks once a beat, so a countdown cue is delivered on the first tick at or after its time, up to one beat late.

## Quick Start

```bash
git clone https://github.com/SuperInstance/tminus-dispatcher
cd tminus-dispatcher
npm install

# Start the dispatcher (listens on this machine unless told otherwise)
npm start

# In another terminal, in the same folder, run the simulation
node tests/simulate.js
```

The simulation expects a freshly started dispatcher: one of its checks counts the agents, so a second run against the same process reports a failure.

This page describes 1.1.0. Version 1.0.2 on npm is older: it installs no command and does not send `PHASE_ADVANCE`, and its default listening address differs (set `TMINUS_HOST=127.0.0.1` to keep it on this machine). From this source, `npm install -g .` gives you a `tminus-dispatcher` command.

In a program of your own, `const { TminusDispatcher } = require('@superinstance/tminus-dispatcher')` gives you the dispatcher without a server around it. In 1.0.2, requiring the package started the server and gave you nothing.

## Architecture

```
┌────────────────────────────────────────────────┐
│            T-Minus Dispatcher                  │
│                                                │
│  ┌──────────┐  ┌──────────┐  ┌──────────────┐ │
│  │  Agent   │  │   Cue    │  │  Phase Group  │ │
│  │ Registry │  │Scheduler │  │   Manager    │ │
│  └──────────┘  └──────────┘  └──────────────┘ │
│  ┌──────────┐  ┌──────────┐                   │
│  │  Beat    │  │    WS    │                   │
│  │  Engine  │  │  Handler │                   │
│  └──────────┘  └──────────┘                   │
└────────────────────────────────────────────────┘
```

## Agent State Machine

```
OFFLINE → REGISTERED → LISTENING → CUED → PRIMED → FIRING → COMPLETE
                 ↕          ↑         ↕        ↕        ↑
             (reconnect)   └─────────┴────┴────┘
                           (return to listening after complete,
                            or from cued/primed on next cue in group)
```

## API

### WebSocket (ws://host:8765)

Messages are JSON with this envelope:

```json
{ "type": "REGISTER", "seq": 1, "ts": 1710000000000, "payload": { ... } }
```

| Client → Server | Payload |
|-----------------|---------|
| `REGISTER` | `{name, timbre?, frequency?, latency_ms?, context_depth?}` |
| `SUBSCRIBE` | `{phase_groups: ["gather"]}` |
| `CUE` | `{target_id, offset_beats, phase_group, payload?}` |
| `FIRE` | `{}` |
| `REPORT` | `{result, duration_beats, phase_group}` |
| `PING` | `{}` |
| `UNSUBSCRIBE` | `{phase_groups: ["review"]}` |

| Server → Client | Payload |
|-----------------|---------|
| `REGISTERED` | `{agent_id, state, phase_groups?}` |
| `CUED` | `{cue_id, source, offset_beats, delay_ms, phase_group, payload?}` |
| `PRIMED` | `{cue_id, source, phase_group, pre_cued, offset_beats, payload?}` |
| `FIRE_ACK` | `{agent_id, state}` |
| `COMPLETE_ACK` | `{agent_id, state, cues_completed, result}` |
| `PHASE_ADVANCE` | `{group, point}` |
| `ERROR` | `{code, message}` |
| `PONG` | `{}` |

`REGISTERED` is also the reply to `SUBSCRIBE`, `UNSUBSCRIBE` and `CUE`; the reply to `CUE` carries `{cue_id, target_id, offset_beats, phase_group, pre_cued, delay_ms}`. A reply's `seq` is the request's `seq` plus one. Messages the server sends unprompted have `seq` 1. An agent that sends no `PING` for 30 seconds is marked offline at the next sweep (every 15 seconds).

### Phase advance

A cue in a phase group opens an alignment point (`P_001`, `P_002`, ...) if none is open. When every agent that was in the group at that moment has sent a `REPORT` for it, or has left the group, all members get `PHASE_ADVANCE`, and the next cue opens the next point.

### REST (http://host:8765)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check with stats |
| `GET` | `/agents` | List all agents |
| `GET` | `/agents/:id` | Agent detail |
| `DELETE` | `/agents/:id` | Force-deregister |
| `GET` | `/phase-groups` | List phase groups |
| `GET` | `/cues` | Active/pending cues |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TMINUS_PORT` | `8765` | Server port |
| `TMINUS_HOST` | `127.0.0.1` (and `::1`, so `localhost` works) | Bind address. `0.0.0.0` accepts connections from other machines. The Docker image sets it to `0.0.0.0`, so publish the port only where you want it reached (`-p 127.0.0.1:8765:8765` for this machine). |

## Pre-Cueing Pattern

The **negative t-minus** pattern enables long-running agents that start early:

```
critic CUE(chronicler, -5, deliver)
```

→ Chronicler immediately transitions to PRIMED
→ "You should already be delivering — you started 5 beats ago"

This is how the Chronicle pattern works: chroniclers begin narrating before the main composition is complete, so they're ready to deliver when the waveform aligns.

## Development

```bash
# Run tests (each one starts its own dispatcher on a free port)
npm test

# Custom port
TMINUS_PORT=9999 npm start

# Simulate against it
TMINUS_URL=ws://localhost:9999 node tests/simulate.js
```

---

## 🧑‍✈️ Repo Ensign

This repository has a resident ensign: **Chronia**, the **Temporal Heartbeat Keeper**.

See [AGENT.md](./AGENT.md) to learn how to summon me.
