# Diagram Full Flow OpenClaw + Telegram (Mini-Me Focus)

Tai lieu nay mo ta full flow khi user tuong tac Telegram theo 2 scenario trong tam:
- Dung command Mini-Me.
- Nhan tin tu do de chat voi model.

Participant co dinh trong cac sequence:
`User`, `Telegram`, `Monitor`, `BotHandlers`, `MsgContext`, `Dispatch`, `CmdCore`, `PluginCmd`, `MiniMeCmd`, `Reasoning`, `Model`, `MiniMeDB`, `Outbound`.

## 1) System Overview Diagram

```mermaid
flowchart TD
  User[User]
  Telegram[Telegram]
  Monitor[Monitor]
  BotHandlers[BotHandlers]
  MsgContext[MsgContext]
  Dispatch[Dispatch]
  CmdCore[CmdCore]
  PluginCmd[PluginCmd]
  MiniMeCmd[MiniMeCmd]
  Reasoning[Reasoning]
  Model[Model]
  MiniMeDB[(MiniMeDB)]
  Outbound[Outbound]

  User -->|DM, command, callback| Telegram
  Telegram -->|update/polling| Monitor
  Monitor -->|create bot + runner| BotHandlers
  BotHandlers -->|build context + gate allowlist/pairing| MsgContext
  MsgContext -->|dispatchReplyFromConfig| Dispatch

  Dispatch -->|command path| CmdCore
  CmdCore -->|plugin first| PluginCmd
  PluginCmd -->|/add /today /week /plan /remember /memory /start /done /timezone /forgetme| MiniMeCmd

  MiniMeCmd -->|read/write workspace data| MiniMeDB
  MiniMeCmd -->|/plan => runInteractiveReasoning| Reasoning
  Reasoning -->|context + persist reasoning_runs| MiniMeDB
  Reasoning -->|gateway agent run| Model
  Model -->|reasoning text or fallback| Reasoning

  Dispatch -->|free-text path| Model
  Model -->|optional tool/memory read-write| MiniMeDB

  Dispatch -->|queue final/tool/block payload| Outbound
  MiniMeCmd -->|reply payload + buttons/keyboard| Outbound
  Outbound -->|sendPayload/sendText/sendMedia| Telegram
  Telegram --> User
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

  User->>Telegram: Gui command (/add|/today|/week|/plan|/remember|/memory|/start|/done|/timezone|/forgetme)
  Telegram->>Monitor: update (polling/webhook)
  Monitor->>BotHandlers: on("message")
  BotHandlers->>MsgContext: build context + allowlist/pairing checks
  MsgContext->>Dispatch: dispatchReplyFromConfig()
  Dispatch->>CmdCore: handleCommands()
  CmdCore->>PluginCmd: matchPluginCommand() (plugin truoc built-in)

  alt Command match Mini-Me
    PluginCmd->>MiniMeCmd: executePluginCommand()
    MiniMeCmd->>MiniMeCmd: ensureMinimeDmOnly()
    alt Khong phai DM Telegram
      MiniMeCmd-->>Dispatch: "Mini-Me currently supports Telegram DM only..."
    else DM hop le
      MiniMeCmd->>MiniMeCmd: ensureWorkspace()
      MiniMeCmd->>MiniMeDB: idempotency.exists/upsert
      alt /plan
        MiniMeCmd->>Reasoning: runInteractiveReasoning()
        Reasoning->>MiniMeDB: doc tasks/memories/events
        Reasoning->>Model: gateway chat.wait()
        alt Backend OK
          Model-->>Reasoning: outputText
        else Timeout/loi backend
          Reasoning-->>Reasoning: deterministic fallback
        end
        Reasoning->>MiniMeDB: insert reasoning_runs
        Reasoning-->>MiniMeCmd: result (degraded hoac success)
      else Cac command CRUD khac
        MiniMeCmd->>MiniMeDB: read/write tasks/memories/workspace/time_segments
      end
      MiniMeCmd-->>Dispatch: ReplyPayload (text + buttons/replyMarkup/removeKeyboard)
    end
  else Khong match plugin command
    PluginCmd-->>CmdCore: null
    CmdCore-->>Dispatch: tiep tuc sang built-in/model flow
  end

  Dispatch->>Outbound: sendPayload()
  Outbound->>Telegram: sendMessageTelegram()
  Telegram-->>User: Nhan phan hoi + inline buttons/reply keyboard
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
  participant MiniMeCmd
  participant Reasoning
  participant Model
  participant MiniMeDB
  participant Outbound

  User->>Telegram: Gui tin nhan tu do (khong phai command)
  Telegram->>Monitor: update
  Monitor->>BotHandlers: on("message")
  BotHandlers->>MsgContext: normalize + gate allowlist/pairing + session key
  MsgContext->>Dispatch: dispatchReplyFromConfig()
  Dispatch->>CmdCore: handleCommands() trong inline action phase
  CmdCore->>PluginCmd: matchPluginCommand()
  PluginCmd-->>CmdCore: no match
  CmdCore-->>Dispatch: shouldContinue=true

  Dispatch->>Model: getReplyFromConfig() -> runPreparedReply() -> runReplyAgent()
  opt Neu model goi memory/tool lien quan du lieu
    Model->>MiniMeDB: read/write memory rows theo workspace
  end

  alt Model backend tra ket qua binh thuong
    Model-->>Dispatch: final/tool/block payload
  else Thieu API key hoac loi provider
    Model-->>Dispatch: error text (vi du No API key found for provider ...)
  end

  Dispatch->>Outbound: send final reply
  Outbound->>Telegram: sendPayload/sendText
  Telegram-->>User: User nhan cau tra loi model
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
  participant Reasoning
  participant Model
  participant MiniMeDB
  participant Outbound

  User->>Telegram: Tap inline button (callback_data: /start <id> hoac /done <id> hoac /today)
  Telegram->>Monitor: callback_query update
  Monitor->>BotHandlers: on("callback_query")
  BotHandlers->>Telegram: answerCallbackQuery() ngay lap tuc
  BotHandlers->>BotHandlers: parse callback_data + policy checks
  BotHandlers->>MsgContext: tao synthetic message tu callback_data
  MsgContext->>Dispatch: dispatchReplyFromConfig()
  Dispatch->>CmdCore: handleCommands()
  CmdCore->>PluginCmd: matchPluginCommand()
  PluginCmd->>MiniMeCmd: execute plugin command
  MiniMeCmd->>MiniMeDB: update task/memory/workspace + idempotency
  MiniMeCmd-->>Dispatch: ReplyPayload
  Dispatch->>Outbound: sendPayload()
  Outbound->>Telegram: gui ket qua cho chat
  Telegram-->>User: user thay trang thai moi + nut tiep theo
```

## 5) Scenario / Error Matrix

| Scenario/Error | Where detected | User-visible response | Recoverability |
|---|---|---|---|
| Unauthorized command | `src/plugins/commands.ts` (`executePluginCommand`, `requireAuth`) | `"This command requires authorization."` | Recoverable: pair/allowlist dung user roi gui lai command |
| Mini-Me DM-only reject | `extensions/minime/src/telegram/dm-guard.ts` (`ensureMinimeDmOnly`) | `"Mini-Me currently supports Telegram DM only. Please message me in a private chat."` | Recoverable: chuyen sang Telegram private chat |
| Ambiguous task prefix (`/start`/`/done`) | `extensions/minime/src/telegram/command-engine.ts` (`resolveTaskPrefix`) | Danh sach match de user chon prefix cu the hon | Recoverable: gui lai voi prefix dai hon hoac full UUID |
| Timezone location auto-detect fail | `extensions/minime/src/telegram/command-engine.ts` (`resolveTimezoneFromCoordinates`) | `"Could not auto-detect timezone... Please set manually with /timezone <IANA>."` | Recoverable: dung `/timezone Asia/Ho_Chi_Minh` hoac gui location lai |
| Model auth missing (provider key) | `src/agents/model-auth.ts` | Loi kieu `"No API key found for provider ..."` | Recoverable: cau hinh auth/profile dung provider/model roi retry |
| Reasoning timeout/degraded fallback (`/plan`) | `extensions/minime/src/reasoning/index.ts` + suffix o `command-engine.ts` | Tra deterministic fallback + marker `[Reasoning degraded: deterministic fallback response.]` | Recoverable: he thong van tra loi; co the chay lai khi backend on dinh |

## Code mapping used for this diagram

- Telegram inbound/callback/outbound core:
  - `src/telegram/monitor.ts`
  - `src/telegram/bot-handlers.ts`
  - `src/channels/plugins/outbound/telegram.ts`
- Auto-reply dispatch + model run chain:
  - `src/auto-reply/reply/dispatch-from-config.ts`
  - `src/auto-reply/reply/get-reply.ts`
  - `src/auto-reply/reply/get-reply-run.ts`
  - `src/auto-reply/reply/agent-runner.ts`
- Plugin command precedence/execution:
  - `src/auto-reply/reply/commands-core.ts`
  - `src/auto-reply/reply/commands-plugin.ts`
  - `src/plugins/commands.ts`
- Mini-Me Telegram commands/reasoning:
  - `extensions/minime/src/telegram/command-engine.ts`
  - `extensions/minime/src/telegram/index.ts`
  - `extensions/minime/src/reasoning/index.ts`
