import type { Principal } from '../auth/authenticate.ts'
import type { CapabilityContext } from '../capabilities/define.ts'
import { KODY_CELLD_VERSION, type Env } from '../env.ts'
import { defaultResponseLimitBytes, executeRun, runRecordMaxIdempotencyKeyLength } from '../execute/engine.ts'
import { recordAudit } from '../lib/audit.ts'
import { errorToJson, KodyError } from '../lib/errors.ts'
import { profileTools, toolProfilesFromEnv, type ProfileTool } from '../oauth/tool-profiles.ts'
import { search, type SearchInput } from './search.ts'
import { searchToolSchema } from './tool-schemas.ts'

export { searchToolSchema } from './tool-schemas.ts'

type JsonRpcId = string | number | null
type JsonRpcRequest = { jsonrpc: '2.0'; id?: JsonRpcId; method: string; params?: unknown }

const PROTOCOL_VERSION = '2025-06-18'

const executeToolSchema = {
	type: 'object',
	properties: {
		code: {
			type: 'string',
			description:
				"Single ES module with a default export function. Import { kody, packageStorage } from 'kody:runtime'; import saved package exports from 'kody:<package>/<export>'.",
		},
		params: { type: 'object', description: 'JSON passed as the first argument to the default export.' },
		responseLimit: {
			type: 'integer',
			minimum: 1,
			description: `Max result JSON bytes (default ${defaultResponseLimitBytes}).`,
		},
		conversationId: { type: 'string', description: 'Accepted for Kody compatibility; unused.' },
		memoryContext: { type: 'string', description: 'Accepted for Kody compatibility; unused.' },
		idempotencyKey: {
			type: 'string',
			minLength: 1,
			maxLength: runRecordMaxIdempotencyKeyLength,
			description: 'Replays the recorded result when the same key is seen again.',
		},
	},
	required: ['code'],
}

export const tools = [
	{
		name: 'search',
		title: 'Search Kody capabilities',
		description:
			'Discover capabilities, domains, saved packages, jobs, and guides on this self-hosted Kody. Start here, then call execute with the returned capability ids.',
		inputSchema: searchToolSchema,
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: 'execute',
		title: 'Execute code against Kody',
		description:
			"Run a JavaScript ES module in an isolated Worker. Its default export receives `params` and may call `kody.<capability>(args)` from 'kody:runtime', import saved packages, and fetch the network (secret placeholders are injected only for approved hosts). Returns { ok, result, logs, warnings, gateway }.",
		inputSchema: executeToolSchema,
		annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
	},
]

/** Who is calling /mcp. A non-null `profile` limits the session to that profile's tools. */
export type McpCaller = {
	profile: string | null
	grantId: string | null
	clientName: string | null
}

export function mcpCallerOf(principal: Principal): McpCaller {
	return {
		profile: principal.profile ?? null,
		grantId: principal.oauthGrantId ?? null,
		clientName: principal.clientName,
	}
}

const fullCaller: McpCaller = { profile: null, grantId: null, clientName: null }

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown) {
	return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

function rpcResult(id: JsonRpcId, result: unknown) {
	return { jsonrpc: '2.0', id, result }
}

function toolResult(payload: unknown, isError = false) {
	return {
		content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
		structuredContent: typeof payload === 'object' && payload !== null ? payload : { value: payload },
		isError,
	}
}

export async function runExecuteTool(args: Record<string, unknown>, ctx: CapabilityContext) {
	let entry: { kind: 'adhoc'; code: string } | { kind: 'package'; packageName: string; exportName: string }
	if (args.invoke !== undefined) {
		if (args.code !== undefined) throw new KodyError('invalid_input', 'Provide exactly one of "code" or "invoke".')
		const match = typeof args.invoke === 'string' ? /^kody:(@[^/]+\/[^/]+)\/(.+)$/.exec(args.invoke.trim()) : null
		if (!match) {
			throw new KodyError('invalid_input', '"invoke" must be in the form kody:@scope/package/export.')
		}
		entry = { kind: 'package', packageName: match[1]!, exportName: match[2]! }
	} else {
		if (typeof args.code !== 'string' || !args.code.trim()) {
			throw new KodyError('invalid_args', 'execute requires a non-empty `code` string.')
		}
		entry = { kind: 'adhoc', code: args.code }
	}
	const result = await executeRun(ctx.env, ctx.exports, {
		kind: 'execute',
		user: ctx.user,
		entry,
		params: args.params ?? {},
		responseLimit: typeof args.responseLimit === 'number' ? args.responseLimit : undefined,
		idempotencyKey: typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined,
	})
	if (result.mcpContent) {
		const { mcpContent, ...structured } = result
		return {
			content: [...mcpContent, { type: 'text', text: JSON.stringify(structured) }],
			structuredContent: structured,
			isError: false,
		}
	}
	return toolResult(result, !result.ok)
}

function listedProfileTools(tools: Array<ProfileTool>) {
	return tools.map((tool) => ({
		name: tool.name,
		...(tool.title ? { title: tool.title } : {}),
		description: tool.description,
		inputSchema: tool.inputSchema,
		annotations: tool.annotations,
	}))
}

/**
 * A profile tool call runs exactly its bound package export. The caller
 * context is set by the server (any client-sent `caller` is overwritten), and
 * every call — run or refused — leaves one audit entry with the tool name and
 * grant id only, never the arguments.
 */
async function callProfileTool(name: string, args: Record<string, unknown>, ctx: CapabilityContext, caller: McpCaller) {
	const profile = caller.profile!
	const tool = profileTools(toolProfilesFromEnv(ctx.env), profile).find((candidate) => candidate.name === name)
	const audit = (outcome: 'ok' | 'error' | 'refused') =>
		recordAudit(ctx.env, {
			actor: `user:${ctx.user.id}`,
			action: 'mcp_profile.call',
			target: name.slice(0, 64),
			details: { profile, grantId: caller.grantId, clientName: caller.clientName, outcome },
		})
	if (!tool) {
		await audit('refused')
		return toolResult(
			{
				error: 'tool_not_allowed',
				message: `"${name}" is not available to this connection. It is limited to the "${profile}" tools.`,
			},
			true,
		)
	}
	const { caller: _ignored, ...rest } = args
	let result: Awaited<ReturnType<typeof executeRun>>
	try {
		result = await executeRun(ctx.env, ctx.exports, {
			kind: 'package',
			user: ctx.user,
			entry: { kind: 'package', packageName: tool.packageName, exportName: tool.exportName },
			params: {
				...rest,
				caller: { via: profile, tool: tool.name, grantId: caller.grantId, clientName: caller.clientName },
			},
			trigger: `mcp_profile:${profile}`,
		})
	} catch (error) {
		// A missing package, sealed entry or quota throws before a result; it is still one audited call.
		await audit('error')
		throw error
	}
	await audit(result.ok ? 'ok' : 'error')
	// Profile clients get the export's result (or error), not run logs or gateway details.
	const payload = result.ok
		? { ok: true, result: result.result }
		: { ok: false, error: result.error ?? { message: 'The tool failed.' } }
	return toolResult(payload, !result.ok)
}

async function callTool(name: string, args: Record<string, unknown>, ctx: CapabilityContext) {
	if (name === 'search') return toolResult(await search(args as SearchInput, ctx))
	if (name === 'execute') return runExecuteTool(args, ctx)
	throw new KodyError('unknown_tool', `Unknown tool "${name}".`, { status: 404 })
}

async function handleRpc(message: JsonRpcRequest, ctx: CapabilityContext, caller: McpCaller): Promise<unknown | null> {
	const id = message.id ?? null
	const params = (message.params ?? {}) as Record<string, unknown>
	const limited = caller.profile !== null
	switch (message.method) {
		case 'initialize':
			if (limited) {
				return rpcResult(id, {
					protocolVersion: PROTOCOL_VERSION,
					capabilities: {
						tools: { listChanged: false },
						prompts: { listChanged: false },
						resources: { listChanged: false },
					},
					serverInfo: { name: 'kody-celld', version: KODY_CELLD_VERSION },
					instructions:
						toolProfilesFromEnv(ctx.env).profiles.get(caller.profile!)?.description ??
						'Limited Kody connection: only the listed tools are available.',
				})
			}
			return rpcResult(id, {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {
					tools: { listChanged: false },
					prompts: { listChanged: false },
					resources: { listChanged: false },
				},
				serverInfo: { name: 'kody-celld', version: KODY_CELLD_VERSION },
				instructions:
					'Self-hosted Kody core on celld. Call `search` to discover capability ids, then `execute` with an ES module whose default export calls kody.<id>(args). Secret values are never returned; use {{secret:name}} placeholders in fetch requests.',
			})
		case 'notifications/initialized':
		case 'notifications/cancelled':
		case 'notifications/roots/list_changed':
			return null
		case 'ping':
			return rpcResult(id, {})
		case 'tools/list':
			if (limited) {
				return rpcResult(id, { tools: listedProfileTools(profileTools(toolProfilesFromEnv(ctx.env), caller.profile!)) })
			}
			return rpcResult(id, { tools })
		case 'prompts/list':
			return rpcResult(id, { prompts: [] })
		case 'resources/list':
			return rpcResult(id, { resources: [] })
		case 'resources/templates/list':
			return rpcResult(id, { resourceTemplates: [] })
		case 'tools/call': {
			const name = typeof params.name === 'string' ? params.name : ''
			const args = (params.arguments ?? {}) as Record<string, unknown>
			try {
				if (limited) return rpcResult(id, await callProfileTool(name, args, ctx, caller))
				return rpcResult(id, await callTool(name, args, ctx))
			} catch (error) {
				if (error instanceof KodyError && (error.code === 'unknown_tool' || error.code === 'invalid_args')) {
					return rpcError(id, -32602, error.message, error.toJSON())
				}
				return rpcResult(id, toolResult(errorToJson(error), true))
			}
		}
		default:
			return rpcError(id, -32601, `Method not found: ${message.method}`)
	}
}

/** Streamable HTTP transport (stateless JSON responses; no SSE stream). */
export async function handleMcpRequest(
	request: Request,
	ctx: CapabilityContext,
	_env: Env,
	caller: McpCaller = fullCaller,
): Promise<Response> {
	if (request.method === 'GET') {
		return Response.json(
			{
				error: 'method_not_allowed',
				message: 'This server answers JSON-RPC over POST only; it does not open SSE streams.',
			},
			{ status: 405, headers: { allow: 'POST, DELETE' } },
		)
	}
	if (request.method === 'DELETE') return new Response(null, { status: 204 })
	if (request.method !== 'POST') {
		return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: 'POST, DELETE' } })
	}
	let body: unknown
	try {
		body = await request.json()
	} catch {
		return Response.json(rpcError(null, -32700, 'Parse error'), { status: 400 })
	}
	const messages = Array.isArray(body) ? body : [body]
	const responses: Array<unknown> = []
	for (const message of messages) {
		if (!message || typeof message !== 'object' || typeof (message as JsonRpcRequest).method !== 'string') {
			responses.push(rpcError(null, -32600, 'Invalid Request'))
			continue
		}
		const response = await handleRpc(message as JsonRpcRequest, ctx, caller)
		if (response !== null) responses.push(response)
	}
	if (responses.length === 0) return new Response(null, { status: 202 })
	const payload = Array.isArray(body) ? responses : responses[0]
	return Response.json(payload, { headers: { 'mcp-protocol-version': PROTOCOL_VERSION } })
}
