/**
 * Integration tests for MatrixConnector custom commands and the silent
 * plugin-command response path, driven through processQuery.
 *
 * The silent-command test doubles as a regression guard: it exercises
 * connectors/matrix.ts:651 which calls CommandHandler — a missing import
 * (once shipped) throws ReferenceError and fails this test, while
 * `bun x tsc` cannot catch it because tsconfig only covers src/.
 */

import { describe, expect, test } from "bun:test"
import { EventEmitter } from "events"
import fs from "fs"
import os from "os"
import path from "path"
import { MatrixConnector } from "../../connectors/matrix"
import { clearConfigCache } from "../../src/config"

class FakeACPClient extends EventEmitter {
  cancelled = false

  constructor(private response: string) {
    super()
  }

  async prompt(): Promise<string> {
    return this.response
  }

  cancel(): void {
    this.cancelled = true
  }
}

const baseContext = {
  roomId: "!room:example.org",
  sender: "@user:example.org",
  eventId: "$event",
  replyThreadRootId: "$threadroot",
  sessionId: "!room:example.org:$threadroot",
}

function fakeConnector(
  promptResponse: string,
  config: Record<string, unknown>,
): { connector: MatrixConnector; replies: string[]; retries: () => number } {
  const replies: string[] = []
  let retries = 0
  const connector = new MatrixConnector()
  ;(connector as any).log = (...args: unknown[]) => {}
  ;(connector as any).logError = (...args: unknown[]) => {}
  ;(connector as any).sendReply = async (_c: unknown, text: string) => replies.push(text)
  ;(connector as any).createSession = (client: unknown) => ({ client })
  ;(connector as any).getOrCreateSession = async () => {
    const client = new FakeACPClient(promptResponse)
    return { client, createdAt: new Date(), lastActivity: new Date(), messageCount: 0, inputChars: 0, outputChars: 0, lastEventIds: new Map<string, string>() }
  }
  ;(connector as any).recreateACPSession = async () => {
    retries++
    const client = new FakeACPClient(promptResponse)
    return { client, createdAt: new Date(), lastActivity: new Date(), messageCount: 0, inputChars: 0, outputChars: 0, lastEventIds: new Map<string, string>() }
  }
  ;(connector as any).config = { ...(connector as any).config, connector: "matrix" }
  ;(connector as any).checkRateLimit = () => true
  ;(connector as any).markQueryActive = (id: string, abort: () => void) => ({ sessionId: id, id: 1, aborted: false, abort })
  ;(connector as any).markQueryDone = () => {}
  ;(connector as any).userErrorMessage = (generic: string) => generic
  ;(connector as any).resolveSessionWorkspace = () => null

  // Config injection through the module-level getConfig cache.
  const file = path.join(os.tmpdir(), `ocb-cmds-int-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify(config), "utf8")
  process.env.CHAT_BRIDGE_CONFIG = file
  clearConfigCache()

  return { connector, replies, retries: () => retries }
}

async function processQuery(connector: MatrixConnector, context: unknown, query: string): Promise<void> {
  await (MatrixConnector.prototype as any).processQuery.call(connector, context, query)
}

/** The path the Matrix message gate actually uses for slash messages. */
async function handleCommand(connector: MatrixConnector, context: unknown, query: string): Promise<void> {
  await (MatrixConnector.prototype as any).handleCommand.call(
    connector,
    (context as any).sessionId,
    query,
    async (text: string) => { (connector as any).__replies.push(text) },
    {},
  )
}

function captureReplies(connector: MatrixConnector): string[] {
  const replies: string[] = []
  ;(connector as any).__replies = replies
  ;(connector as any).sendReply = async (_c: unknown, text: string) => replies.push(text)
  return replies
}

describe("MatrixConnector custom commands + silent plugin commands", () => {
  test("silent plugin command: no retry, confirmation instead of the Sorry failure", async () => {
    const { connector, replies, retries } = fakeConnector("", {
      customCommands: {},
    })

    await processQuery(connector, baseContext, "/profile_go_glm_and_free")

    expect(retries()).toBe(0)
    expect(replies.length).toBe(1)
    expect(replies[0]).toContain("executed")
    expect(replies[0]).not.toContain("Sorry")
  })

  test("custom command executes locally with placeholders and no ACP round-trip", async () => {
    const { connector, retries } = fakeConnector("", {
      customCommands: {
        profile: { exec: ["/bin/echo", "room={roomId}", "thread={threadId}", "args={args}"] },
      },
    })
    const replies = captureReplies(connector)

    await handleCommand(connector, baseContext, "/profile_go_glm_and_free")

    expect(retries()).toBe(0)
    expect(replies.length).toBe(1)
    // {roomId} strips the thread suffix; {threadId} is the full thread id.
    expect(replies[0]).toBe("room=!room:example.org thread=!room:example.org:$threadroot args=go_glm_and_free")
  })

  test("prototype-chain command names do not resolve (hasOwn guard)", async () => {
    const { connector, replies, retries } = fakeConnector("", { customCommands: {} })

    await processQuery(connector, baseContext, "/toString")
    await processQuery(connector, baseContext, "/constructor")

    // Neither matched a custom command nor crashed on inherited properties;
    // both fell through to the OpenCode forwarding path (empty prompt response
    // → silent-command confirmation).
    expect(retries()).toBe(0)
    expect(replies.every((text) => text.includes("executed"))).toBe(true)
  })

  test("missing executable reports a failure instead of throwing", async () => {
    const { connector } = fakeConnector("", {
      customCommands: { broken: { exec: ["/nonexistent-binary-ocb-test", "{args}"], timeoutMs: 5000 } },
    })
    const replies = captureReplies(connector)

    await handleCommand(connector, baseContext, "/broken")

    expect(replies.length).toBe(1)
    expect(replies[0]).toContain("failed")
  })

  test("timeout kills the command and reports it", async () => {
    const { connector } = fakeConnector("", {
      customCommands: { slow: { exec: ["/bin/sleep", "30"], timeoutMs: 500 } },
    })
    const replies = captureReplies(connector)

    await handleCommand(connector, baseContext, "/slow")

    expect(replies.length).toBe(1)
    expect(replies[0]).toContain("timed out after")
  })

  test("runaway output is stopped at the capture limit", async () => {
    const { connector } = fakeConnector("", {
      customCommands: { flood: { exec: ["/usr/bin/yes"] } },
    })
    const replies = captureReplies(connector)

    await handleCommand(connector, baseContext, "/flood")

    expect(replies.length).toBe(1)
    expect(replies[0]).toContain("capture limit")
  })

  test("multibyte output survives capture and truncation", async () => {
    const { connector } = fakeConnector("", {
      customCommands: {
        uni: { exec: ["/bin/echo", "привет🙂🙂🙂🙂🙂🙂🙂🙂"], maxOutputChars: 12 },
      },
    })
    const replies = captureReplies(connector)

    await handleCommand(connector, baseContext, "/uni")

    expect(replies.length).toBe(1)
    expect(replies[0]).toContain("привет")
    expect(replies[0]).toContain("(truncated)")
    // No U+FFFD replacement garbage from a split code point.
    expect(replies[0]).not.toContain("\uFFFD")
  })
})
