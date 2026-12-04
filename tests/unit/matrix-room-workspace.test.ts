/**
 * Unit tests for Matrix per-room workspace binding resolution
 * (MatrixConnector.resolveSessionWorkspace)
 */

import { describe, test, expect, afterEach } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { MatrixConnector } from "../../connectors/matrix"

const ROOM_ID = "!roomabc:example.org"
const THREAD_ROOT = "$event123"
const THREAD_SESSION_ID = `${ROOM_ID}:${THREAD_ROOT}`

const workspaces: string[] = []

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocb-room-ws-"))
  workspaces.push(dir)
  return dir
}

function makeConnectorWithRooms(rooms: Record<string, unknown>): MatrixConnector {
  const connector = new MatrixConnector()
  // resolveSessionWorkspace reads the bindings through the protected
  // roomBindings() hook — override it for the duration of the test.
  ;(connector as any).roomBindings = () => rooms
  return connector
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("resolveSessionWorkspace", () => {
  test("returns null when the rooms map is empty (default behavior)", () => {
    const connector = makeConnectorWithRooms({})
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBeNull()
  })

  test("resolves by the full thread session id (roomId + thread root)", () => {
    const workspace = makeWorkspace()
    const connector = makeConnectorWithRooms({
      [THREAD_SESSION_ID]: { workspace },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(workspace)
  })

  test("roomId key wins for thread session ids (roomId takes priority)", () => {
    const byRoom = makeWorkspace()
    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace: byRoom },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(byRoom)
    // A plain room session (thread isolation off) resolves the same binding.
    expect(connector.resolveSessionWorkspace(ROOM_ID)).toBe(byRoom)
  })

  test("full-id binding takes priority over the roomId binding", () => {
    const byRoom = makeWorkspace()
    const byThread = makeWorkspace()
    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace: byRoom },
      [THREAD_SESSION_ID]: { workspace: byThread },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(byThread)
    expect(connector.resolveSessionWorkspace(ROOM_ID)).toBe(byRoom)
  })

  test("room ids containing colons are not split by the first colon", () => {
    const workspace = makeWorkspace()
    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace },
    })
    // Matrix room ids already contain ':'; the thread suffix boundary is
    // the last ':$' occurrence, so this must resolve by ROOM_ID.
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(workspace)
  })

  test("falls back to null when the bound workspace does not exist", () => {
    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace: "/nonexistent/opencode-chat-bridge-workspace" },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBeNull()
  })

  test("copies agentsMd into the workspace when it has no AGENTS.md", () => {
    const workspace = makeWorkspace()
    const source = makeWorkspace()
    const sourceAgentsMd = path.join(source, "AGENTS.md")
    fs.writeFileSync(sourceAgentsMd, "# source agents md\n", "utf8")

    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace, agentsMd: sourceAgentsMd },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(workspace)
    expect(
      fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8"),
    ).toBe("# source agents md\n")
  })

  test("does not overwrite an existing AGENTS.md in the workspace", () => {
    const workspace = makeWorkspace()
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# repo own\n", "utf8")
    const source = makeWorkspace()
    const sourceAgentsMd = path.join(source, "AGENTS.md")
    fs.writeFileSync(sourceAgentsMd, "# source agents md\n", "utf8")

    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace, agentsMd: sourceAgentsMd },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(workspace)
    expect(
      fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8"),
    ).toBe("# repo own\n")
  })

  test("continues without seeding when agentsMd source is missing", () => {
    const workspace = makeWorkspace()
    const connector = makeConnectorWithRooms({
      [ROOM_ID]: { workspace, agentsMd: "/nonexistent/AGENTS.md" },
    })
    expect(connector.resolveSessionWorkspace(THREAD_SESSION_ID)).toBe(workspace)
    expect(fs.existsSync(path.join(workspace, "AGENTS.md"))).toBeFalse()
  })
})
