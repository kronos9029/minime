# Diagram Full Flow OpenClaw + Telegram (Mini-Me Focus)

Tai lieu nay map 1:1 theo code hien tai cho:

- Mini-Me command path (`/plan`, `/add`, `/start`, `/done`, ...).
- Free-text chat path (`runReplyAgent`) co bridge context tu `minime.sqlite`.
- Callback path (bat buoc `answerCallbackQuery` truoc nghiep vu).
- Services loop (prompt action-turn 30s + sweep cleanup 6h).

## Nguyen tac Core-first

- Telegram inbound vao OpenClaw core truoc (`dispatchReplyFromConfig`).
- Plugin command duoc match truoc built-in command trong `handleCommands`.
- Free-text tiep tuc dung core agent path; Mini-Me chi bo sung context DB.
- Outbound Telegram gui qua `src/channels/plugins/outbound/telegram.ts`.

Participants dung trong sequence:
`User`, `Telegram`, `Monitor`, `BotHandlers`, `MsgContext`, `Dispatch`, `CmdCore`, `PluginCmd`, `MiniMeCmd`, `Reasoning`, `Model`, `MiniMeDB`, `Outbound`, `Services`.

## 1) System Overview Diagram

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}} }%%
flowchart TD
  User[User] --> Telegram[Telegram]
  Telegram --> Monitor[Monitor]
  Monitor --> BotHandlers[BotHandlers]

  BotHandlers --> Gate[allowlist and pairing gate]
  Gate -->|message| MsgContext[MsgContext]

  BotHandlers -->|callback_query| Ack[answerCallbackQuery first]
  Ack --> CbRoute{special callback handled in bot handlers}
  CbRoute -->|commands_page and models| CbDirect[edit or reply directly in Telegram]
  CbDirect --> Telegram
  CbRoute -->|normal callback_data| MsgContext

  MsgContext --> Dispatch[Dispatch]
  Dispatch --> CmdCore[CmdCore]
  CmdCore --> PluginCmd{PluginCmd match before built-in}

  PluginCmd -->|yes| MiniMeCmd[MiniMeCmd]
  MiniMeCmd --> MiniMeDB[(MiniMeDB minime.sqlite)]
  MiniMeCmd --> Reasoning[Reasoning]
  Reasoning --> Model[Model backend Codex CLI]
  Model --> Reasoning
  Reasoning --> MiniMeDB

  PluginCmd -->|no| FreeText[Core free-text path]
  FreeText --> Prep[getReplyFromConfig and runPreparedReply]
  Prep --> Bridge[buildMinimeFreetextContextSection]
  Bridge --> MiniMeDB
  Prep --> Model

  Dispatch --> Outbound[Outbound]
  MiniMeCmd --> Outbound
  Outbound --> Telegram
  Telegram --> User

  Services[Services loop every 30s and 6h] --> MiniMeDB
  Services --> Outbound
```

## 2) Sequence A - Mini-Me Command Path

```mermaid
sequenceDiagram
  participant User
  participant Telegram
  participant Monitor
  participant BotHandlers
  participant MsgContext
  participant Dispatch
  participant CmdCore
  participant PluginCmd
  participant MiniMeCmd
  participant Reasoning
  participant Model
  participant MiniMeDB
  participant Outbound

  User->>Telegram: Gui command /add /today /week /plan /remember /memory /start /done /timezone /forgetme
  Telegram->>Monitor: update
  Monitor->>BotHandlers: on message
  BotHandlers->>MsgContext: normalize + allowlist/pairing gate
  MsgContext->>Dispatch: dispatchReplyFromConfig
  Dispatch->>CmdCore: handleCommands
  CmdCore->>PluginCmd: match plugin command first

  alt match Mini-Me command
    PluginCmd->>MiniMeCmd: executePluginCommand
    MiniMeCmd->>MiniMeCmd: withGuards = DM guard + workspace resolve + idempotency

    alt /plan
      MiniMeCmd->>MiniMeDB: load open tasks + personality_profiles
      MiniMeCmd->>MiniMeCmd: build goal from user brief + tasks + personality hints
      MiniMeCmd->>MiniMeCmd: check plan reasoning cache by workspace and goal
      alt cache miss
        MiniMeCmd->>Reasoning: runInteractiveReasoning
        Reasoning->>Model: backend call
        alt schema valid
          Model-->>Reasoning: structured output
        else invalid timeout provider issue
          Reasoning-->>Reasoning: one repair retry, then deterministic fallback if needed
        end
        Reasoning->>MiniMeDB: insert reasoning_runs + reasoning_outputs + events + distilled memories
        MiniMeCmd->>MiniMeCmd: set cache TTL 90s
      else cache hit
        MiniMeCmd->>MiniMeCmd: reuse cached reasoning result
      end
      MiniMeCmd->>MiniMeCmd: create in-memory timeline options proposal A B C
      MiniMeCmd->>MiniMeDB: create decision_snapshots for A/B/C/D
      MiniMeCmd-->>Dispatch: text + /minime_plan_approve option + /minime_plan_reject + optional /minime_approve /minime_reject + /minime_decide

    else /add
      MiniMeCmd->>MiniMeDB: insert task
      MiniMeCmd->>MiniMeDB: find active timeline plan by local date
      alt no active plan
        MiniMeCmd-->>Dispatch: Added task + Start now button
      else active plan exists
        MiniMeCmd->>MiniMeCmd: check existing pending timeline proposal in memory store
        alt existing pending proposal found
          MiniMeCmd-->>Dispatch: return existing proposal + /minime_plan_approve /minime_plan_reject
        else no existing proposal
          MiniMeCmd->>Reasoning: runInteractiveReasoning for reschedule
          MiniMeCmd->>MiniMeCmd: store pending proposal in memory store
          MiniMeCmd-->>Dispatch: proposed schedule update + approve reject buttons
        end
      end

    else /minime_plan_approve
      MiniMeCmd->>MiniMeCmd: load and validate pending proposal from memory store
      MiniMeCmd->>MiniMeDB: apply draft as active plan, old plan => superseded
      MiniMeCmd->>MiniMeDB: insert timeline_replans trigger manual or conflict
      MiniMeCmd-->>Dispatch: Applied schedule update + Today button

    else /minime_plan_reject
      MiniMeCmd->>MiniMeCmd: mark proposal rejected in memory store
      MiniMeCmd->>MiniMeCmd: enforce MAX_TIMELINE_REPLAN_ATTEMPTS
      MiniMeCmd->>Reasoning: generate alternative attempt + 1
      MiniMeCmd->>MiniMeCmd: store new pending timeline proposal in memory store
      MiniMeCmd-->>Dispatch: new proposal + approve reject buttons

    else /start
      MiniMeCmd->>MiniMeDB: task status in_progress + open task_time_segments
      MiniMeCmd->>MiniMeDB: mark matching timeline_blocks to started
      MiniMeCmd-->>Dispatch: Started + Done button

    else /done
      MiniMeCmd->>MiniMeDB: task status done + close open task_time_segments
      MiniMeCmd->>MiniMeDB: record learning outcome baseline quality=unknown
      MiniMeCmd->>MiniMeDB: mark timeline block done and compute lateByMin
      MiniMeCmd->>MiniMeDB: read workspace_schedule_prefs replan_delay_threshold_min (default 20)
      alt lateByMin >= threshold and remaining open tasks > 0
        MiniMeCmd->>Reasoning: runInteractiveReasoning for replan draft
        Reasoning->>MiniMeDB: persist run output events and memories
        MiniMeCmd->>MiniMeDB: auto-apply draft as active plan and insert timeline_replans trigger delay
      end
      MiniMeCmd-->>Dispatch: Completed + quality buttons + Today

    else /remember /memory /today /week /timezone /forgetme /minime_decide /minime_quality
      MiniMeCmd->>MiniMeDB: read write repositories
      MiniMeCmd-->>Dispatch: reply payload
    end

  else no plugin match
    PluginCmd-->>CmdCore: null
    CmdCore-->>Dispatch: continue built-in or model path
  end

  Dispatch->>Outbound: sendPayload
  Outbound->>Telegram: sendMessageTelegram
  Telegram-->>User: user receives reply and buttons
```

## 3) Sequence B - Free-text Model Chat Path

```mermaid
sequenceDiagram
  participant User
  participant Telegram
  participant Monitor
  participant BotHandlers
  participant MsgContext
  participant Dispatch
  participant CmdCore
  participant PluginCmd
  participant Model
  participant MiniMeDB
  participant Outbound

  User->>Telegram: Gui free-text message
  Telegram->>Monitor: update
  Monitor->>BotHandlers: on message
  BotHandlers->>MsgContext: normalize + allowlist/pairing gate
  MsgContext->>Dispatch: dispatchReplyFromConfig
  Dispatch->>CmdCore: handleCommands
  CmdCore->>PluginCmd: match plugin command
  PluginCmd-->>CmdCore: no match
  CmdCore-->>Dispatch: shouldContinue true

  Dispatch->>Model: getReplyFromConfig
  Model->>Model: runPreparedReply
  Model->>MiniMeDB: buildMinimeFreetextContextSection (telegram workspace scoped)
  alt workspace context found
    MiniMeDB-->>Model: memories + personality_profiles section
  else no workspace or db unavailable
    MiniMeDB-->>Model: no minime context section
  end
  Model->>Model: runReplyAgent

  opt model calls memory tools
    Model->>MiniMeDB: memory_search / memory_get / memory_put on db/memory paths
  end

  alt provider success
    Model-->>Dispatch: final reply payload
  else provider auth missing or backend error
    Model-->>Dispatch: error text payload
  end

  Dispatch->>Outbound: send reply
  Outbound->>Telegram: sendPayload
  Telegram-->>User: user receives answer
```

## 4) Sequence C - Callback Button Path

```mermaid
sequenceDiagram
  participant User
  participant Telegram
  participant Monitor
  participant BotHandlers
  participant MsgContext
  participant Dispatch
  participant CmdCore
  participant PluginCmd
  participant MiniMeCmd
  participant MiniMeDB
  participant Outbound

  User->>Telegram: tap inline button
  Telegram->>Monitor: callback_query update
  Monitor->>BotHandlers: on callback_query
  BotHandlers->>Telegram: answerCallbackQuery immediately
  BotHandlers->>BotHandlers: parse callback_data + enforce callback scope + allowlist policy

  alt callback is commands_page or model picker
    BotHandlers->>Telegram: edit or delete or reply directly
  else callback is command style payload
    BotHandlers->>MsgContext: build synthetic message from callback_data
    MsgContext->>Dispatch: dispatchReplyFromConfig
    Dispatch->>CmdCore: handleCommands
    CmdCore->>PluginCmd: match plugin command
    PluginCmd->>MiniMeCmd: execute command
    MiniMeCmd->>MiniMeDB: update task proposal decision memory
    MiniMeCmd-->>Dispatch: ReplyPayload
    Dispatch->>Outbound: sendPayload
    Outbound->>Telegram: send result
    Telegram-->>User: updated state
  end
```

## 5) Sequence D - Services Loop + Late Done Auto-replan

```mermaid
sequenceDiagram
  participant Services
  participant MiniMeDB
  participant Outbound
  participant Telegram
  participant User
  participant MiniMeCmd
  participant Reasoning

  Services->>MiniMeDB: on start sweep expired reasoning_outputs
  Services->>MiniMeDB: on start sweep expired reasoning_action_proposals
  Services->>MiniMeDB: on start run action-turn check once

  loop every 6h
    Services->>MiniMeDB: delete reasoning_outputs where expires_at < now
    Services->>MiniMeDB: delete expired reasoning_action_proposals
  end

  loop every 30s
    Services->>MiniMeDB: list active workspaces and active plan for local date
    MiniMeDB-->>Services: timeline task blocks with state != done
    alt start_local <= now < end_local
      Services->>MiniMeDB: idempotency timeline:start:workspace:plan:block
      Services->>Outbound: send Start button
    else now outside active block window
      Services-->>Services: no action-turn prompt
    end
  end

  Outbound->>Telegram: sendMessageTelegram
  Telegram-->>User: user taps Done from command flow or manual command
  User->>Telegram: /done taskPrefix
  Telegram->>MiniMeCmd: command enters Mini-Me command path
  MiniMeCmd->>MiniMeDB: mark task done and timeline block done
  alt lateByMin >= replan_delay_threshold_min and remaining tasks exist
    MiniMeCmd->>Reasoning: runInteractiveReasoning for replan draft
    Reasoning->>MiniMeDB: persist run output events and memories
    MiniMeCmd->>MiniMeDB: auto-apply draft as active plan and insert timeline_replans trigger delay
    MiniMeCmd->>Outbound: reply done result + auto-applied schedule update
  else no replan condition
    MiniMeCmd->>Outbound: reply done result only
  end
```

## 6) Scenario / Error Matrix

| Scenario/Error                         | Where detected                                                               | User-visible response                             | Recoverability                            |
| -------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------- |
| Unauthorized command                   | `src/plugins/commands.ts`                                                    | `This command requires authorization.`            | Pair/allowlist xong gui lai command      |
| Mini-Me DM-only reject                 | `extensions/minime/src/telegram/dm-guard.ts`                                 | `Mini-Me currently supports Telegram DM only...`  | Chuyen sang private chat                  |
| Ambiguous task prefix `/start` `/done` | `extensions/minime/src/telegram/command-engine.ts`                           | Danh sach match de user chon prefix ro hon        | Gui lai prefix dai hon hoac full id       |
| Timezone auto-detect fail              | `extensions/minime/src/telegram/command-engine.ts`                           | Huong dan dung `/timezone <IANA>`                 | Dat timezone tay                          |
| Provider auth missing                  | model auth layer + agent runner                                              | `No API key found for provider ...`               | Cau hinh auth profile dung provider       |
| Reasoning schema invalid sau repair    | `extensions/minime/src/reasoning/index.ts`                                   | Van tra fallback text voi marker degraded         | Retry khi backend on dinh                 |
| Schedule proposal expired              | in-memory timeline proposal store + `/minime_plan_approve` `/minime_plan_reject` | `Schedule proposal expired...`                | Tao proposal moi qua `/add` hoac `/plan`  |
| Mutating action proposal expired       | `reasoning_action_proposals` + `/minime_approve`                             | `Proposal expired...`                             | Chay `/plan` lai de tao proposal moi      |
| Late auto-replan generation fail       | `/done` handler catch block                                                  | Van tra ket qua done, khong crash luong           | User co the goi `/plan` tao lich moi      |

## 7) Code mapping

- Telegram inbound and callback:
  - `src/telegram/monitor.ts`
  - `src/telegram/bot-handlers.ts`
- Dispatch and model chain:
  - `src/auto-reply/reply/dispatch-from-config.ts`
  - `src/auto-reply/reply/get-reply.ts`
  - `src/auto-reply/reply/get-reply-run.ts`
  - `src/auto-reply/reply/agent-runner.ts`
- Free-text Mini-Me DB context bridge:
  - `src/auto-reply/reply/minime-freetext-context.ts`
- Plugin command execution:
  - `src/auto-reply/reply/commands-core.ts`
  - `src/auto-reply/reply/commands-plugin.ts`
  - `src/plugins/commands.ts`
- Mini-Me command, reasoning, services:
  - `extensions/minime/src/telegram/command-engine.ts`
  - `extensions/minime/src/reasoning/index.ts`
  - `extensions/minime/src/services/index.ts`
