/**
 * MCP tool profiles: a limited OAuth grant that sees a fixed list of named
 * tools instead of the full `search` + `execute` surface. Each tool is bound to
 * one saved package export. Operators define profiles in
 * `KODY_MCP_TOOL_PROFILES` (JSON, or base64 of the JSON). docs/mcp-tool-profiles.md
 *
 * Fail closed: a profile client with no configured profile gets no tools, and a
 * profile can only ever narrow a grant, never widen it.
 */

export const profileScopePrefix = 'kody:profile:'

export type ProfileTool = {
	name: string
	title?: string
	description: string
	inputSchema: Record<string, unknown>
	annotations: {
		readOnlyHint: boolean
		destructiveHint: boolean
		openWorldHint: boolean
		idempotentHint?: boolean
	}
	packageName: string
	exportName: string
}

export type ToolProfile = { name: string; description: string | null; tools: Array<ProfileTool> }

export type ToolProfiles = { profiles: Map<string, ToolProfile>; error: string | null }

const profileNamePattern = /^[a-z][a-z0-9-]{0,31}$/
const toolNamePattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const packagePattern = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/
/** Tool names a profile may never bind: the full surface stays full-grant only. */
const reservedToolNames = new Set(['search', 'execute'])

/** OAuth clients registered with a redirect on these hosts are forced into this profile. */
export const forcedProfileHosts: Array<{ profile: string; host: (hostname: string) => boolean }> = [
	{
		profile: 'chatgpt',
		host: (hostname) =>
			hostname === 'chatgpt.com' ||
			hostname.endsWith('.chatgpt.com') ||
			hostname === 'openai.com' ||
			hostname.endsWith('.openai.com'),
	},
]

/** The profile a client is forced into by its registered redirect URIs, or null for a normal client. */
export function forcedProfileForClient(client: { redirectUris: Array<string> }): string | null {
	for (const uri of client.redirectUris) {
		let hostname: string
		try {
			hostname = new URL(uri).hostname.toLowerCase().replace(/\.$/, '')
		} catch {
			continue
		}
		for (const rule of forcedProfileHosts) if (rule.host(hostname)) return rule.profile
	}
	return null
}

/** Profile named in a space-separated scope string, or null when the scope is a full grant. */
export function profileFromScope(scope: string): string | null {
	const found = scope
		.split(/\s+/)
		.filter((part) => part.startsWith(profileScopePrefix))
		.map((part) => part.slice(profileScopePrefix.length))
	// Two different profiles on one grant can only come from tampering: refuse both.
	if (found.length === 0) return null
	// An empty name ("kody:profile:") must not read as a full grant.
	return new Set(found).size === 1 && found[0] ? found[0] : '!conflict'
}

export function profileScope(profile: string) {
	return `${profileScopePrefix}${profile}`
}

/**
 * The scope a consent will grant. A forced client always gets exactly its
 * profile; another client gets a profile only when it asked for a configured
 * one (`kody:profile:<name>` in `scope`). Never returns a widened scope.
 */
export function grantScopeFor(input: {
	baseScope: string
	requestedScope: string | null
	client: { redirectUris: Array<string> }
	profiles: ToolProfiles
}): { scope: string; profile: string | null } {
	const forced = forcedProfileForClient(input.client)
	if (forced) return { scope: joinScope(input.baseScope, profileScope(forced)), profile: forced }
	const requested = profileFromScope(input.requestedScope ?? '')
	if (requested && requested !== '!conflict' && input.profiles.profiles.has(requested)) {
		return { scope: joinScope(input.baseScope, profileScope(requested)), profile: requested }
	}
	return { scope: input.baseScope, profile: null }
}

function joinScope(...parts: Array<string>) {
	return [...new Set(parts.join(' ').split(/\s+/).filter(Boolean))].join(' ')
}

function decodeConfig(raw: string): unknown {
	const text = raw.trimStart().startsWith('{') ? raw : atob(raw.trim())
	return JSON.parse(text)
}

function parseTool(value: unknown, where: string): ProfileTool {
	if (!value || typeof value !== 'object') throw new Error(`${where}: expected an object`)
	const tool = value as Record<string, unknown>
	const name = tool.name
	if (typeof name !== 'string' || !toolNamePattern.test(name)) throw new Error(`${where}: invalid tool name`)
	if (reservedToolNames.has(name)) throw new Error(`${where}: "${name}" is reserved for full grants`)
	if (typeof tool.description !== 'string' || !tool.description.trim()) {
		throw new Error(`${where}: description is required`)
	}
	if (typeof tool.package !== 'string' || !packagePattern.test(tool.package)) {
		throw new Error(`${where}: package must be @scope/name`)
	}
	const exportName = tool.export === undefined ? '.' : tool.export
	if (typeof exportName !== 'string' || !/^(\.|[a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.test(exportName)) {
		throw new Error(`${where}: invalid export`)
	}
	const inputSchema = tool.inputSchema ?? { type: 'object', properties: {} }
	if (!inputSchema || typeof inputSchema !== 'object' || (inputSchema as { type?: unknown }).type !== 'object') {
		throw new Error(`${where}: inputSchema must be a JSON schema with type "object"`)
	}
	const annotations = (tool.annotations ?? {}) as Record<string, unknown>
	const readOnlyHint = annotations.readOnlyHint === true
	return {
		name,
		...(typeof tool.title === 'string' ? { title: tool.title } : {}),
		description: tool.description,
		inputSchema: inputSchema as Record<string, unknown>,
		annotations: {
			readOnlyHint,
			// Profile tools are never destructive: deletes/admin stay full-grant only.
			destructiveHint: false,
			openWorldHint: annotations.openWorldHint === true,
			...(typeof annotations.idempotentHint === 'boolean' ? { idempotentHint: annotations.idempotentHint } : {}),
		},
		packageName: tool.package,
		exportName,
	}
}

/** Parses `KODY_MCP_TOOL_PROFILES`. A broken config yields no profiles plus an error (fail closed). */
export function parseToolProfiles(raw: string | undefined): ToolProfiles {
	const profiles = new Map<string, ToolProfile>()
	if (!raw?.trim()) return { profiles, error: null }
	try {
		const config = decodeConfig(raw) as { profiles?: unknown }
		if (!config || typeof config !== 'object' || !config.profiles || typeof config.profiles !== 'object') {
			throw new Error('expected { "profiles": { "<name>": { "tools": [...] } } }')
		}
		for (const [name, value] of Object.entries(config.profiles as Record<string, unknown>)) {
			if (!profileNamePattern.test(name)) throw new Error(`profile "${name}": invalid name`)
			const body = value as { description?: unknown; tools?: unknown }
			if (!body || !Array.isArray(body.tools)) throw new Error(`profile "${name}": tools must be an array`)
			const tools = body.tools.map((tool, index) => parseTool(tool, `profile "${name}" tool ${index}`))
			const names = new Set(tools.map((tool) => tool.name))
			if (names.size !== tools.length) throw new Error(`profile "${name}": duplicate tool names`)
			profiles.set(name, {
				name,
				description: typeof body.description === 'string' ? body.description : null,
				tools,
			})
		}
		return { profiles, error: null }
	} catch (error) {
		return { profiles: new Map(), error: `KODY_MCP_TOOL_PROFILES: ${(error as Error).message}` }
	}
}

let cached: { raw: string | undefined; parsed: ToolProfiles } | null = null

export function toolProfilesFromEnv(env: { KODY_MCP_TOOL_PROFILES?: string | undefined }): ToolProfiles {
	if (cached && cached.raw === env.KODY_MCP_TOOL_PROFILES) return cached.parsed
	const parsed = parseToolProfiles(env.KODY_MCP_TOOL_PROFILES)
	if (parsed.error) console.error(`[kody-celld] ${parsed.error}; profile grants get no tools`)
	cached = { raw: env.KODY_MCP_TOOL_PROFILES, parsed }
	return parsed
}

/** Tools a profile grant may see; unknown or conflicting profiles see none. */
export function profileTools(profiles: ToolProfiles, profile: string): Array<ProfileTool> {
	return profiles.profiles.get(profile)?.tools ?? []
}
