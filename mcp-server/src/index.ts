#!/usr/bin/env node
// ============================================================
// Taamul Connect MCP server — entry point.
//
// A stdio Model Context Protocol server that exposes the Taamul Connect
// public API (`/api/v1`) as MCP tools, so an MCP client (Claude
// Desktop, Cursor, etc.) can drive a self-hosted WhatsApp CRM in
// natural language.
//
// Transport is stdio: logs MUST go to stderr, never stdout (stdout
// is the protocol channel). Configuration comes from the environment
// — see .env.example / README.md.
// ============================================================

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { TaamulClient } from './client.js';
import { registerTools } from './tools/index.js';

// package.json version, kept in sync manually with package.json and
// server.json (and rebuilt into the plugin bundle by `npm run bundle`).
const VERSION = '0.13.0';

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new TaamulClient(config);

  const server = new McpServer({ name: 'taamul-connect-mcp', version: VERSION });
  const groups = registerTools(server, client, config);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Stderr only — stdout is reserved for the MCP protocol.
  console.error(
    `Taamul Connect MCP server v${VERSION} ready — instance ${config.baseUrl}, ` +
      `tool groups: ${groups.join(', ')}` +
      (config.enableWrites ? '' : ' (read-only; set TAAMUL_ENABLE_WRITES to allow changes)'),
  );
}

main().catch((err) => {
  console.error(`Failed to start Taamul Connect MCP server: ${(err as Error).message}`);
  process.exit(1);
});
