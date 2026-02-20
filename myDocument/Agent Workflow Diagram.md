# Agent Workflow Diagram (System Interaction Flow)

## Core-first rules

- Mini-Me khong tao transport rieng; Telegram inbound van di qua OpenClaw core.
- Plugin command duoc xu ly truoc built-in command trong `handleCommands`.
- Free-text van chay `runReplyAgent`; Mini-Me chi bridge context tu `minime.sqlite`.
- Outbound Telegram luon di qua outbound adapter cua core.

## Main flow

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}} }%%
flowchart TD
  User[Telegram User] --> Telegram[Telegram Bot API]
  Telegram --> Monitor[telegram monitor]
  Monitor --> BotHandlers[bot handlers]

  BotHandlers --> Gate[allowlist and pairing gate]
  Gate -->|message| Dispatch[dispatchReplyFromConfig]

  BotHandlers -->|callback_query| Ack[answerCallbackQuery first]
  Ack --> CallbackMsg[synthetic message from callback_data]
  CallbackMsg --> Gate

  Dispatch --> CmdCore[handleCommands]
  CmdCore --> PluginMatch{plugin command matched}

  PluginMatch -->|yes| MiniMeCmd[Mini-Me command engine]
  MiniMeCmd --> Guard[dm guard + workspace resolve + idempotency]
  Guard --> CmdType{command type}

  CmdType -->|plan| PlanPath[runInteractiveReasoning]
  PlanPath --> Reasoning[reasoning module]
  Reasoning --> Model[model backend via Codex CLI]
  Model --> Reasoning
  Reasoning --> MiniMeDB[(minime.sqlite)]
  PlanPath --> TimelinePersist[create in memory options and persist timeline on approve]
  TimelinePersist --> Outbound[outbound telegram adapter]

  CmdType -->|add| AddPath[insert task and maybe create in-memory schedule proposal]
  AddPath --> MiniMeDB
  AddPath --> Outbound

  CmdType -->|minime_plan_approve or minime_plan_reject| ProposalPath[apply or reject timeline proposal]
  ProposalPath --> MiniMeCmd
  ProposalPath --> MiniMeDB
  ProposalPath --> Outbound

  CmdType -->|start done today week remember memory timezone forgetme decide quality| OtherCmds[task memory timezone learning actions]
  OtherCmds --> MiniMeDB
  OtherCmds --> Outbound

  PluginMatch -->|no| FreeText[core free text path]
  FreeText --> Prep[getReplyFromConfig and runPreparedReply]
  Prep --> Bridge[buildMinimeFreetextContextSection]
  Bridge --> MiniMeDB
  Prep --> RunReply[runReplyAgent]
  RunReply --> ReplyResult[provider reply or error text]
  ReplyResult --> Outbound

  Outbound --> Telegram
  Telegram --> User

  Services[minime services loop every 30s and sweep every 6h] --> MiniMeDB
  Services --> Outbound
```

## Service loop + late done auto replan

```mermaid
sequenceDiagram
  participant Services
  participant MiniMeDB
  participant Outbound
  participant Telegram
  participant User
  participant MiniMeCmd
  participant Reasoning

  loop every 30s
    Services->>MiniMeDB: load active workspace and active plan for local date
    MiniMeDB-->>Services: task blocks with state != done
    alt start_local <= now < end_local
      Services->>MiniMeDB: idempotency key timeline:start:workspace:plan:block
      Services->>Outbound: send Start button
    else now outside active block window
      Services-->>Services: no prompt
    end
  end

  Outbound->>Telegram: sendMessageTelegram
  Telegram-->>User: show Start button
  User->>Telegram: tap Done button from command flow or send /done
  Telegram->>MiniMeCmd: command enters Mini-Me command path
  MiniMeCmd->>MiniMeDB: task done + close segments + mark timeline block done
  alt lateByMin >= replan_delay_threshold_min and open tasks remain
    MiniMeCmd->>Reasoning: runInteractiveReasoning for replan draft
    Reasoning->>MiniMeDB: persist run output events and memories
    MiniMeCmd->>MiniMeDB: auto-apply new active plan + insert timeline_replans trigger delay
    MiniMeCmd->>Outbound: reply completed + auto-applied schedule update
  else no replan condition
    MiniMeCmd->>Outbound: reply done result only
  end
```
