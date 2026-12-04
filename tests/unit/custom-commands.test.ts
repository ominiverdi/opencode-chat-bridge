/**
 * Unit tests for operator-defined custom commands (customCommands) and the
 * silent plugin-command response handling.
 */

import { describe, test, expect, afterEach } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { CommandHandler } from "../../src/connector-base"
import { isSilentCommandExecution, SILENT_COMMAND_MAX_MS } from "../../src/acp-response-diagnostics"
import { clearConfigCache } from "../../src/config"

const TMP_FILES: string[] = []

function writeTempConfig(config: unknown): void {
  const file = path.join(os.tmpdir(), `ocb-custom-cmds-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify(config), "utf8")
  TMP_FILES.push(file)
  // getConfig() caches per process; point the search path at the temp file.
  process.env.CHAT_BRIDGE_CONFIG = file
  clearConfigCache()
}

afterEach(() => {
  for (const file of TMP_FILES.splice(0)) fs.rmSync(file, { force: true })
  delete process.env.CHAT_BRIDGE_CONFIG
  clearConfigCache()
})

// =============================================================================
// Silent plugin-command execution
// =============================================================================

describe("isSilentCommandExecution", () => {
  const diagnostic = { source: "acp-no-text" as const, acpChars: 0, bridgeChars: 0, cleanChars: 0 }

  test("matches: slash-shaped prompt, instant empty end_turn, no tool activity", () => {
    expect(isSilentCommandExecution({
      diagnostic,
      hadToolActivity: false,
      imageCount: 0,
      promptDurationMs: 90,
      query: "/profile_go_glm_and_free",
    })).toBeTrue()
  })

  test("rejects plain-text prompts (old empty-response retry applies)", () => {
    expect(isSilentCommandExecution({
      diagnostic,
      hadToolActivity: false,
      imageCount: 0,
      promptDurationMs: 90,
      query: "summarize",
    })).toBeFalse()
  })

  test("rejects slow turns (a real LLM failure, not a command)", () => {
    expect(isSilentCommandExecution({
      diagnostic,
      hadToolActivity: false,
      imageCount: 0,
      promptDurationMs: SILENT_COMMAND_MAX_MS + 1,
      query: "/profile_x",
    })).toBeFalse()
  })

  test("rejects turns with tool activity or images", () => {
    expect(isSilentCommandExecution({
      diagnostic,
      hadToolActivity: true,
      imageCount: 0,
      promptDurationMs: 90,
      query: "/profile_x",
    })).toBeFalse()
    expect(isSilentCommandExecution({
      diagnostic,
      hadToolActivity: false,
      imageCount: 1,
      promptDurationMs: 90,
      query: "/profile_x",
    })).toBeFalse()
  })

  test("rejects non-empty responses (bridge-capture-lost etc.)", () => {
    expect(isSilentCommandExecution({
      diagnostic: { source: "bridge-capture-lost", acpChars: 100, bridgeChars: 0, cleanChars: 0 },
      hadToolActivity: false,
      imageCount: 0,
      promptDurationMs: 90,
      query: "/profile_x",
    })).toBeFalse()
  })
})

describe("CommandHandler.formatSilentCommandMessage", () => {
  test("states the execution and how to verify, without the Sorry panic", () => {
    const message = CommandHandler.formatSilentCommandMessage()
    expect(message).toContain("executed")
    expect(message).toContain("/status")
    expect(message).not.toContain("Sorry")
  })
})

// =============================================================================
// Custom command resolution + execution (through the connector)
// =============================================================================

describe("customCommands resolution and execution", () => {
  // The connector lives in connector-base.ts; resolution is exercised through
  // a minimal subclass. Imported lazily to keep the top of the file readable.
  const { BaseConnector } = require("../../src/connector-base")

  class TestConnector extends BaseConnector<any> {
    workspace: string | null = null
    constructor() {
      super({
        connector: "test",
        trigger: "!oc",
        botName: "Test",
        rateLimitSeconds: 5,
        sessionRetentionDays: 7,
      })
    }
    protected override resolveSessionWorkspace(): string | null {
      return this.workspace
    }
  }

  afterEach(() => {
    // reset between tests
  })

  test("resolves the exact command with explicit args", () => {
    writeTempConfig({ customCommands: { profile: { exec: ["/bin/echo", "{args}"], description: "Switch profile" } } })
    const connector = new TestConnector()
    const resolved = (connector as any).resolveCustomCommand("profile", ["go_glm_and_free"])
    expect(resolved).toEqual({
      name: "profile",
      args: "go_glm_and_free",
      config: { exec: ["/bin/echo", "{args}"], description: "Switch profile" },
    })
  })

  test("longest _-suffix prefix match turns /profile_x into profile with an implicit arg", () => {
    writeTempConfig({
      customCommands: {
        profile: { exec: ["/bin/echo", "{args}"] },
        profile_long: { exec: ["/bin/echo", "long:{args}"] },
      },
    })
    const connector = new TestConnector()
    const resolved = (connector as any).resolveCustomCommand("profile_go_glm_and_free", [])
    expect(resolved).not.toBeNull()
    expect(resolved.name).toBe("profile")
    expect(resolved.args).toBe("go_glm_and_free")
  })

  test("longest prefix wins over a shorter overlapping key", () => {
    writeTempConfig({
      customCommands: {
        profile: { exec: ["/bin/echo", "{args}"] },
        profile_long: { exec: ["/bin/echo", "long:{args}"] },
      },
    })
    const connector = new TestConnector()
    const resolved = (connector as any).resolveCustomCommand("profile_long_value", [])
    expect(resolved.name).toBe("profile_long")
    expect(resolved.args).toBe("value")
  })

  test("implicit _-suffix arg merges with explicit args", () => {
    writeTempConfig({ customCommands: { profile: { exec: ["/bin/echo", "{args}"] } } })
    const connector = new TestConnector()
    const resolved = (connector as any).resolveCustomCommand("profile_x", ["extra"])
    expect(resolved.args).toBe("x extra")
  })

  test("returns null without customCommands or without a match", () => {
    writeTempConfig({ customCommands: {} })
    const connector = new TestConnector()
    expect((connector as any).resolveCustomCommand("profile", [])).toBeNull()
    expect((connector as any).isCustomCommand("profile")).toBeFalse()
    writeTempConfig({ customCommands: { profile: { exec: ["/bin/echo"] } } })
    expect((connector as any).isCustomCommand("profile")).toBeTrue()
    expect((connector as any).isCustomCommand("unknowncmd")).toBeFalse()
  })

  test("executes with placeholders substituted and sends the output", async () => {
    writeTempConfig({
      customCommands: {
        greet: { exec: ["/bin/echo", "room={roomId}", "thread={threadId}", "args={args}"] },
      },
    })
    const connector = new TestConnector()
    const sent: string[] = []
    await (connector as any).handleCustomCommand(
      "ses_abc123",
      { name: "greet", args: "hello world", config: { exec: ["/bin/echo", "room={roomId}", "thread={threadId}", "args={args}"] } },
      async (text: string) => sent.push(text),
    )
    expect(sent.length).toBe(1)
    expect(sent[0]).toBe("room=ses_abc123 thread=ses_abc123 args=hello world")
  })

  test("non-zero exit renders a warning with the captured output", async () => {
    writeTempConfig({ customCommands: { fail: { exec: ["/bin/sh", "-c", "echo boom >&2; exit 3"] } } })
    const connector = new TestConnector()
    const sent: string[] = []
    await (connector as any).handleCustomCommand(
      "ses_abc123",
      { name: "fail", args: "", config: { exec: ["/bin/sh", "-c", "echo boom >&2; exit 3"] } },
      async (text: string) => sent.push(text),
    )
    expect(sent[0]).toContain("exited with code 3")
    expect(sent[0]).toContain("boom")
  })

  test("{workspace} without a room binding reports a configuration error", async () => {
    writeTempConfig({ customCommands: { w: { exec: ["/bin/echo", "{workspace}"] } } })
    const connector = new TestConnector()
    ;(connector as any).workspace = null
    const sent: string[] = []
    await (connector as any).handleCustomCommand(
      "ses_abc123",
      { name: "w", args: "", config: { exec: ["/bin/echo", "{workspace}"] } },
      async (text: string) => sent.push(text),
    )
    expect(sent[0]).toContain("No workspace is bound to this room")
  })

  test("{workspace} uses the room's binding when present", async () => {
    writeTempConfig({ customCommands: { w: { exec: ["/bin/echo", "{workspace}"] } } })
    const connector = new TestConnector()
    ;(connector as any).workspace = "/tmp/oc-test"
    const sent: string[] = []
    await (connector as any).handleCustomCommand(
      "ses_abc123",
      { name: "w", args: "", config: { exec: ["/bin/echo", "{workspace}"] } },
      async (text: string) => sent.push(text),
    )
    expect(sent[0]).toBe("/tmp/oc-test")
  })

  test("long output is truncated", async () => {
    writeTempConfig({
      customCommands: { big: { exec: ["/bin/echo", "x".repeat(50)], maxOutputChars: 10 } },
    })
    const connector = new TestConnector()
    const sent: string[] = []
    await (connector as any).handleCustomCommand(
      "ses_abc123",
      { name: "big", args: "", config: { exec: ["/bin/echo", "x".repeat(50)], maxOutputChars: 10 } },
      async (text: string) => sent.push(text),
    )
    expect(sent[0].length).toBeLessThanOrEqual(25)
    expect(sent[0]).toContain("(truncated)")
  })
})
