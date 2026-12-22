// Pure-ECMAScript MCP client and extension core (P24a). The protocol is
// written against the MCP spec and pi's own SDK-free client (@earendil-works/pi-mcp)
// instead of using @modelcontextprotocol/sdk, which assumes Node/browser globals
// and cannot run on bare engines (QuickJS / JavaScriptCore via flutter_js).
//
// This package is the Streamable HTTP extension; @yophon/tau-ext-mcp builds on
// the same core and adds a stdio transport for Node hosts.
import type { Extension, Platform } from "@yophon/tau-kernel";
import type { McpProtocolNegotiation } from "./client.ts";
import { StreamableHttpTransport } from "./http.ts";
import { createMcpServers, type McpServerConfig, type McpServerStatus } from "./servers.ts";

export {
	type CallToolResult,
	type InitializeResult,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION,
	McpClient,
	type McpClientOptions,
	type McpConnectOptions,
	type McpContentBlock,
	type McpGetPromptResult,
	type McpProgress,
	type McpPrompt,
	type McpPromptArgument,
	type McpProtocolEra,
	type McpProtocolNegotiation,
	type McpReadResourceResult,
	type McpRequestHandler,
	type McpRequestOptions,
	type McpResource,
	type McpResourceContents,
	type McpResourceTemplate,
	type McpRoot,
	type McpSubscription,
	type McpSubscriptionEnd,
	McpSubscriptionError,
	type McpSubscriptionFilter,
	type McpToolInfo,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "./client.ts";
export {
	ELICITATION_CAPABILITY,
	elicitationForm,
	elicitWithUi,
	MAX_URL_ARGUMENT,
	type McpElicitation,
	type McpElicitHandler,
	type McpElicitResult,
	parseElicitation,
	requiredUrlElicitations,
	URL_ELICITATION_REQUIRED,
	urlArgumentLength,
	urlHost,
} from "./elicitation.ts";
export {
	configuredExposures,
	createMcpResultSchema,
	getMcpToolExposure,
	MAX_SERVERS_SECTION_CHARS,
	MCP_SERVERS_SECTION,
	type McpExposure,
	type McpExposureConfig,
	type McpServerListing,
	reachesServer,
	renderServersSection,
	toToolExposure,
} from "./exposure.ts";
export { encodeHeaderValue, type McpParamHeader, mirroredParams, paramHeaders, standardHeaders } from "./headers.ts";
export {
	type McpAuth,
	McpHttpError,
	McpSessionExpiredError,
	StreamableHttpTransport,
	type StreamableHttpTransportOptions,
} from "./http.ts";
export {
	isJsonRpcNotification,
	isJsonRpcRequest,
	isJsonRpcResponse,
	JSON_RPC_ERROR_CODES,
	type JsonRpcId,
	type JsonRpcMessage,
	type JsonRpcNotification,
	type JsonRpcRequest,
	type JsonRpcResponse,
	MCP_ERROR_CODES,
	MCP_META,
	McpAbortError,
	McpConnectionClosedError,
	McpError,
	McpProbeExitedError,
	McpStreamBrokenError,
	McpTimeoutError,
	parseJsonRpcMessage,
} from "./jsonrpc.ts";
export {
	createMentionProvider,
	findMentions,
	MENTION_LIMIT,
	type MentionResource,
	mentionBlock,
	mentionItems,
	mentionValue,
} from "./mentions.ts";
export { createMcpToolName, MAX_TOOL_NAME_LENGTH, mcpNamespace, sha256Hex } from "./naming.ts";
export {
	mcpPromptCommandName,
	promptArguments,
	promptCommandDescription,
	promptMessageContent,
	promptUsage,
} from "./prompts.ts";
export {
	createMcpResourceTools,
	isMcpAppResource,
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
	LIST_MCP_RESOURCES_TOOL,
	type McpResourceServer,
	type McpResourceToolsOptions,
	READ_MCP_RESOURCE_TOOL,
	RESOURCE_TOOL_NAMES,
} from "./resources.ts";
export {
	convertMcpResult,
	limitMcpContent,
	limitToolText,
	MCP_OUTPUT_MAX_BYTES,
	type McpContentOptions,
	type McpModelContent,
	toModelContent,
	truncateMiddle,
} from "./result.ts";
export {
	createMcpServers,
	declaredToolRisk,
	type McpServerConfig,
	type McpServerStatus,
	type McpServersHandle,
	type McpServersOptions,
	progressLine,
	WAIT_FOR_MCP_SERVERS_TOOL,
} from "./servers.ts";
export {
	type McpTransport,
	type McpTransportCloseListener,
	type McpTransportErrorListener,
	type McpTransportMessageListener,
	type McpTransportSendOptions,
	TransportEvents,
} from "./transport.ts";

const CLIENT_INFO = { name: "tau-ext-mcp-http", version: "0.4.0" };

export interface HttpMcpServerConfig
	extends Pick<
		McpServerConfig,
		"name" | "headers" | "timeoutMs" | "riskFromAnnotations" | "exposure" | "toolExposure" | "description"
	> {
	/** Streamable HTTP endpoint URL. */
	url: string;
}

export type HttpMcpStatus = McpServerStatus;

export interface HttpMcpOptions {
	servers: HttpMcpServerConfig[];
	/**
	 * All HTTP goes through this seam. Injected explicitly (not read from
	 * ExtensionContext) because connect() must be callable outside any event —
	 * reconnect buttons, host entry startup — where no context exists.
	 */
	platform: Platform;
	onStatus?: (status: HttpMcpStatus) => void;
	/**
	 * Keep a GET stream open per server for notifications (tools/list_changed).
	 * Off by default: mobile hosts keep no idle connection; tools are listed at connect.
	 */
	serverNotifications?: boolean;
	/**
	 * "auto" asks each server for MCP 2026-07-28 first; "legacy" (default) only shakes hands. Over HTTP a
	 * probe nobody answers fails the connection instead of falling back, so "auto" suits steady networks.
	 */
	protocolNegotiation?: McpProtocolNegotiation;
}

export interface HttpMcpHandle {
	extension: Extension;
	/**
	 * Idempotent connect/reconnect: initializes every not-yet-connected server,
	 * registers its tools, and never rejects on server failure (offline is
	 * reported via onStatus). Call after ExtensionRegistry.load; session_start
	 * also triggers it on hosts that emit that event.
	 */
	connect: () => Promise<void>;
}

export function createHttpMcpExtension(options: HttpMcpOptions): HttpMcpHandle {
	const { platform } = options;
	const handle = createMcpServers({
		servers: options.servers,
		platform,
		clientInfo: CLIENT_INFO,
		onStatus: options.onStatus,
		...(options.protocolNegotiation ? { protocolNegotiation: options.protocolNegotiation } : {}),
		createTransport: (config) => {
			if (!config.url) throw new Error(`MCP server "${config.name}" must define url`);
			return new StreamableHttpTransport({
				url: config.url,
				platform,
				headers: config.headers,
				openGetStream: options.serverNotifications === true,
			});
		},
		// The same switch holds a 2026-07-28 server's subscriptions/listen stream open (P47).
		listChanged: () => options.serverNotifications === true,
	});
	return {
		extension: handle.extension,
		connect: async () => {
			await handle.connect();
		},
	};
}
