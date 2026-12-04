#!/usr/bin/env bun
/**
 * Discord Connector for OpenCode Chat Bridge
 * 
 * Bridges Discord channels to OpenCode via ACP protocol.
 * 
 * Usage:
 *   bun connectors/discord.ts
 * 
 * Environment variables:
 *   DISCORD_BOT_TOKEN - Bot token from Discord Developer Portal
 */

import fs from "fs"
import path from "path"
import {
  Client,
  GatewayIntentBits,
  Events,
  Partials,
  type Message,
  type TextBasedChannel,
  AttachmentBuilder,
} from "discord.js"
import { ACPClient } from "../src"
import {
  BaseConnector,
  type BaseSession,
  parseCsvList,
  ToolActivityController,
  shouldShowToolOutput,
  extractImagePaths,
  removeImageMarkers,
  sanitizeServerPaths,
} from "../src"
import { getConfig } from "../src/config"

// =============================================================================
// Configuration
// =============================================================================

const config = getConfig()
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN
const TRIGGER = process.env.DISCORD_TRIGGER || config.trigger
const BOT_NAME = config.botName
const SESSION_RETENTION_DAYS = parseInt(process.env.SESSION_RETENTION_DAYS || "7", 10)
const RATE_LIMIT_SECONDS = config.rateLimitSeconds
const ENV_ALLOWED_USERS = parseCsvList(process.env.DISCORD_ALLOWED_USERS)
const ALLOWED_USERS = ENV_ALLOWED_USERS.length > 0 ? ENV_ALLOWED_USERS : config.discord.allowedUsers

// =============================================================================
// Session Type
// =============================================================================

interface ChannelSession extends BaseSession {
  // Discord-specific fields can be added here if needed
}

// =============================================================================
// Discord Connector
// =============================================================================

class DiscordConnector extends BaseConnector<ChannelSession> {
  private client: Client | null = null

  constructor() {
    super({
      connector: "discord",
      trigger: TRIGGER,
      botName: BOT_NAME,
      rateLimitSeconds: RATE_LIMIT_SECONDS,
      sessionRetentionDays: SESSION_RETENTION_DAYS,
      allowedUsers: ALLOWED_USERS,
    })
  }

  // ---------------------------------------------------------------------------
  // Abstract method implementations
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    // Validate configuration
    if (!BOT_TOKEN) {
      console.error("Error: DISCORD_BOT_TOKEN not set")
      console.error("Get it from: discord.com/developers/applications > Your App > Bot > Token")
      process.exit(1)
    }

    this.logStartup()
    await this.cleanupSessions()

    // Create Discord client
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel], // Required for DM support
    })

    // Ready event
    this.client.once(Events.ClientReady, (c) => {
      this.log(`Logged in as ${c.user.tag}`)
      this.log("Listening for messages...")
    })

    // Message handler
    this.client.on(Events.MessageCreate, async (message) => {
      await this.handleMessage(message)
    })

    // Login
    await this.client.login(BOT_TOKEN)
    this.startSessionExpiryLoop()
  }

  async stop(): Promise<void> {
    this.log("Stopping...")
    await this.disconnectAllSessions()

    if (this.client) {
      this.client.destroy()
    }

    this.log("Stopped.")
  }

  async sendMessage(channel: string, text: string): Promise<void> {
    // Not used directly - we reply in context
    this.log(`sendMessage called for ${channel}`)
  }

  // ---------------------------------------------------------------------------
  // Discord-specific methods
  // ---------------------------------------------------------------------------

  private async handleMessage(message: Message): Promise<void> {
    // Ignore bot messages
    if (message.author.bot) return

    // Only handle text-based channels that support sending
    if (!message.channel.isSendable()) return

    const content = message.content.trim()
    const userId = message.author.id
    const channelId = message.channelId

    if (!this.isUserAllowed(userId)) return

    let query = ""

    // Check for trigger prefix (!oc ...)
    const triggerMatch = content.match(new RegExp(`^${TRIGGER}\\s+(.+)`, "is"))
    if (triggerMatch) {
      query = triggerMatch[1].trim()
    }

    // Check for @mention
    if (!query && this.client?.user) {
      const mentionRegex = new RegExp(`^<@!?${this.client.user.id}>\\s*(.*)`, "is")
      const mentionMatch = content.match(mentionRegex)
      if (mentionMatch) {
        query = mentionMatch[1].trim()
        // If just mentioned with no query, provide help
        if (!query) {
          await message.reply(`Hello! You can ask me anything. Example: \`@${this.client.user.username} what's the weather?\` or \`${TRIGGER} what's the weather?\``)
          return
        }
      }
    }

    if (!query) return

    // Deduplicate events (Discord re-deliveries)
    if (this.isDuplicateEvent(message.id)) return

    this.log(`[MSG] ${message.author.tag} in ${channelId}: ${content}`)

    await this.stopMirrorForUserActivity(channelId, query, async (text) => {
      await message.reply(text)
    })

    // Handle commands
    if (query.startsWith("/")) {
      const cmdName = query.slice(1).split(" ")[0].toLowerCase()
      // Custom commands execute a local process — rate-limit them like
      // regular queries; built-in read-only bridge commands stay open.
      if (this.isCustomCommand(cmdName) && !this.checkRateLimit(userId)) {
        await message.reply("Please wait a few seconds before sending another message.")
        return
      }
      await this.handleCommand(channelId, query, async (text) => {
        await message.reply(text)
      })
      return
    }

    // Rate limiting
    if (!this.checkRateLimit(userId)) {
      await message.reply("Please wait a few seconds before sending another message.")
      return
    }

    await this.processQuery(message, query)
  }

  private async processQuery(message: Message, query: string): Promise<void> {
    const startTime = Date.now()
    const channelId = message.channelId

    // Guard against concurrent queries on the same session
    if (this.isQueryActive(channelId)) {
      await message.reply("A request is already running. Please wait for it to finish.")
      return
    }
    this.markQueryActive(channelId)

    // Get or create session
    const session = await this.getOrCreateSession(channelId, (client) =>
      this.createSession(client)
    )

    if (!session) {
      await message.reply("Sorry, I couldn't connect to the AI service.")
      return
    }

    // Update session stats
    session.messageCount++
    session.lastActivity = new Date()
    session.inputChars += query.length

    const client = session.client

    // Track response chunks
    let responseBuffer = ""
    let toolResultsBuffer = ""
    let toolCallCount = 0
    const sentToolOutputs = new Set<string>()

    // Get sendable channel
    const channel = message.channel
    if (!("send" in channel)) return

    const activityMessages = new Map<string, any>()
    const toolActivity = new ToolActivityController(config.toolMessages, {
      create: async (text) => {
        const sent = await channel.send(`> ${text}`)
        activityMessages.set(sent.id, sent)
        return sent.id
      },
      update: async (messageId, text) => {
        const sent = activityMessages.get(messageId)
        if (!sent) throw new Error("Discord activity message is unavailable")
        await sent.edit(`> ${text}`)
      },
      onError: (error) => this.logError("Failed to update tool activity:", error),
    }, {
      sendEvent: async (activityMessage) => { await channel.send(`> ${activityMessage}`) },
      onToolStart: () => { toolCallCount++ },
    })

    // Collect text chunks
    const chunkHandler = (text: string) => {
      responseBuffer += text
    }

    // Collect tool results (may contain images) and optional chat output.
    const updateHandler = async (update: any) => {
      if (update.type === "tool_result" && update.toolResult) {
        toolResultsBuffer += update.toolResult
        const toolName = update.toolName || ""
        if (!shouldShowToolOutput(toolName, config.toolMessages)) return

        const result = update.toolResult.length > 2000
          ? update.toolResult.slice(0, 2000) + "\n... (truncated)"
          : update.toolResult
        const output = result.trim()
        const key = output.slice(0, 100)
        if (output && !sentToolOutputs.has(key)) {
          sentToolOutputs.add(key)
          await channel.send(output)
        }
      }

      if (update.type === "tool_output_delta" && update.partialOutput) {
        const toolName = update.toolName || ""
        if (!shouldShowToolOutput(toolName, config.toolMessages)) return

        const output = update.partialOutput.trim()
        const key = output.slice(0, 100)
        if (output && !sentToolOutputs.has(key)) {
          sentToolOutputs.add(key)
          await channel.send(output)
        }
      }
    }

    // Handle permission rejections
    const permissionHandler = async (event: { permission: string; path: string | null; message: string }) => {
      this.log(`[PERMISSION] Rejected: ${event.permission}${event.path ? ` (${event.path})` : ""}`)
      await channel.send(`> ${event.message}`)
    }

    // Set up listeners
    client.on("activity", toolActivity.handleActivity)
    client.on("tool_activity", toolActivity.handleRevision)
    client.on("chunk", chunkHandler)
    client.on("update", updateHandler)
    client.on("permission_rejected", permissionHandler)

    try {
      // Show typing indicator
      if ("sendTyping" in channel) {
        await channel.sendTyping()
      }

      await client.prompt(query)

      // Process images from tool results
      const toolPaths = extractImagePaths(toolResultsBuffer)
      for (const imagePath of toolPaths) {
        if (fs.existsSync(imagePath)) {
          this.log(`Uploading image from tool result: ${imagePath}`)
          await this.uploadImage(message, imagePath)
        }
      }

      // Process images from response (model might echo paths)
      const responsePaths = extractImagePaths(responseBuffer)
      for (const imagePath of responsePaths) {
        // Skip if already uploaded from tool results
        if (toolPaths.includes(imagePath)) continue
        if (fs.existsSync(imagePath)) {
          this.log(`Uploading image from response: ${imagePath}`)
          await this.uploadImage(message, imagePath)
        }
      }

      // Clean response and send
      const cleanResponse = sanitizeServerPaths(removeImageMarkers(responseBuffer))
      if (cleanResponse) {
        session.outputChars += cleanResponse.length
        
        // Discord has 2000 char limit, split if needed
        await this.sendLongMessage(message, cleanResponse)
      }
      // Log elapsed time
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      const outChars = cleanResponse ? cleanResponse.length : 0
      const tools = toolCallCount > 0 ? `, ${toolCallCount} tool${toolCallCount > 1 ? "s" : ""}` : ""
      this.log(`[DONE] ${elapsed}s (${outChars} chars${tools})`)
    } catch (err) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1)
      this.logError(`[FAIL] ${elapsed}s:`, err)
      await message.reply("Sorry, something went wrong processing your request.")
    } finally {
      await toolActivity.flush()
      client.off("activity", toolActivity.handleActivity)
      client.off("tool_activity", toolActivity.handleRevision)
      client.off("chunk", chunkHandler)
      client.off("update", updateHandler)
      client.off("permission_rejected", permissionHandler)
      if (session) session.lastActivity = new Date()
      this.markQueryDone(channelId)
    }
  }

  private createSession(client: ACPClient): ChannelSession {
    return {
      ...this.createBaseSession(client),
    }
  }

  private async uploadImage(message: Message, filePath: string): Promise<void> {
    try {
      if (!fs.existsSync(filePath)) {
        this.logError(`Image file not found: ${filePath}`)
        return
      }

      const channel = message.channel
      if (!("send" in channel)) return

      const fileName = path.basename(filePath)
      const attachment = new AttachmentBuilder(filePath, { name: fileName })

      await channel.send({ files: [attachment] })
      this.log(`Uploaded image: ${fileName}`)
    } catch (err) {
      this.logError(`Failed to upload image:`, err)
    }
  }

  private async sendLongMessage(message: Message, text: string): Promise<void> {
    const MAX_LENGTH = 2000
    
    if (text.length <= MAX_LENGTH) {
      await message.reply(text)
      return
    }

    const channel = message.channel
    if (!("send" in channel)) return

    // Split by paragraphs or newlines
    const chunks: string[] = []
    let current = ""

    for (const line of text.split("\n")) {
      if ((current + "\n" + line).length > MAX_LENGTH) {
        if (current) chunks.push(current)
        current = line
      } else {
        current = current ? current + "\n" + line : line
      }
    }
    if (current) chunks.push(current)

    // Send first chunk as reply, rest as follow-ups
    for (let i = 0; i < chunks.length; i++) {
      if (i === 0) {
        await message.reply(chunks[i])
      } else {
        await channel.send(chunks[i])
      }
    }
  }
}

// =============================================================================
// Main
// =============================================================================

async function main() {
  const connector = new DiscordConnector()

  // Handle shutdown
  process.on("SIGINT", async () => {
    await connector.stop()
    process.exit(0)
  })
  process.on("SIGTERM", async () => {
    await connector.stop()
    process.exit(0)
  })

  await connector.start()
}

main().catch((err) => {
  console.error("Fatal error:", err)
  process.exit(1)
})
