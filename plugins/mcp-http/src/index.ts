export { plugin, createMcpHttpPlugin, MCP_LEGACY_SUBJECTS } from './plugin.js';
export { RemoteMcpManager }            from './manager.js';
export { HttpMCPClient, createHttpClient } from './client.js';
export { makeProxyTool, proxyToolName } from './proxy-tool.js';
export { gateRemoteHeaders, type RemoteHeaders } from './headers.js';
export type {
  MCPClient, MCPToolDef, MCPToolResult, MCPContentPart,
  MCPRemoteConfig, MCPRemoteServerInfo, McpRemoteService,
} from './types.js';
