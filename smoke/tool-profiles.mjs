// MCP tool-profile grants (docs/mcp-tool-profiles.md). A client registered with
// a ChatGPT redirect is forced into the `chatgpt` profile at consent: its token
// lists only the profile's tools, `search`/`execute` are refused, every other
// bearer route answers 403, refresh keeps the profile, a profile never widens,
// and full-grant clients are unchanged. Token values never leave this process.
//
// The server must run with the CI profile config (see .github/workflows/ci.yml,
// KODY_MCP_TOOL_PROFILES). Without it the forced-profile checks still run and
// the bound-tool checks are skipped, unless SMOKE_REQUIRE_PROFILE_TOOLS=1.
import { createHash, randomBytes } from 'node:crypto'
import { admin, assert, baseUrl, Browser, hiddenInputs, log, McpClient } from './lib.mjs'

const toolPackage = '@kody-smoke/profile-tools'
const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect'

function b64url(buffer) {
	return buffer.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function pkce() {
	const verifier = b64url(randomBytes(32))
	return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

async function register(metadata) {
	const response = await fetch(`${baseUrl}/oauth/register`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(metadata),
	})
	return { status: response.status, json: await response.json() }
}

async function tokenRequest(form) {
	const response = await fetch(`${baseUrl}/oauth/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(form).toString(),
	})
	const json = await response.json().catch(() => ({}))
	return { status: response.status, json, info: { status: response.status, error: json.error, scope: json.scope } }
}

async function signedInBrowser(apiToken) {
	const browser = new Browser()
	const signedIn = await browser.post('/signin', { intent: 'token', token: apiToken, next: '/account' })
	assert(signedIn.status === 303, 'signed in via API token', signedIn)
	return browser
}

/** Consent + code exchange; returns { tokens, consentText }. */
async function connect(browser, clientId, redirectUri, scope) {
	const { verifier, challenge } = pkce()
	const params = {
		response_type: 'code',
		client_id: clientId,
		redirect_uri: redirectUri,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		scope,
		state: b64url(randomBytes(8)),
		resource: `${baseUrl}/mcp`,
	}
	const consent = await browser.get(`/oauth/authorize?${new URLSearchParams(params)}`)
	assert(consent.status === 200, 'consent page renders', { status: consent.status })
	const hidden = hiddenInputs(consent.text)
	const submitted = await browser.post('/oauth/authorize', {
		csrf: hidden.csrf,
		q: hidden.q,
		sig: hidden.sig,
		decision: 'approve',
	})
	assert(submitted.status === 303 && submitted.location, 'consent approve redirects', { status: submitted.status })
	const code = new URL(submitted.location).searchParams.get('code')
	assert(code, 'approve returns a code')
	const tokens = await tokenRequest({
		grant_type: 'authorization_code',
		client_id: clientId,
		code,
		code_verifier: verifier,
		redirect_uri: redirectUri,
		resource: `${baseUrl}/mcp`,
	})
	assert(tokens.status === 200, 'code exchange succeeded', tokens.info)
	return { tokens: tokens.json, consentText: consent.text }
}

async function listToolNames(token) {
	const client = new McpClient(token)
	await client.initialize()
	const listed = await client.rpc('tools/list', {})
	return { client, names: listed.tools.map((tool) => tool.name), tools: listed.tools }
}

async function bearerStatus(pathname, token, init = {}) {
	const response = await fetch(`${baseUrl}${pathname}`, {
		...init,
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
	})
	const body = await response.json().catch(() => ({}))
	return { status: response.status, body }
}

export async function smokeToolProfiles({ mcp }) {
	const requireTools = process.env.SMOKE_REQUIRE_PROFILE_TOOLS === '1'
	await mcp.call('packageSave', {
		files: {
			'package.json': JSON.stringify({
				name: toolPackage,
				version: '1.0.0',
				description: 'Tool-profile smoke exports (kody-celld smoke)',
				exports: { '.': './echo.js', './echo': './echo.js' },
			}),
			'README.md': '# Tool-profile smoke\n\nEchoes its params and the server-set caller.',
			'AGENTS.md': 'Call echo with { text }.',
			'echo.js':
				'export default async function echo(params = {}) { return { text: params.text ?? null, caller: params.caller ?? null } }',
		},
		source: 'smoke/tool-profiles.mjs',
	})
	const browser = await signedInBrowser(mcp.token)

	// --- forced profile at consent ----------------------------------------------
	const reg = await register({
		client_name: 'ChatGPT',
		redirect_uris: [chatgptRedirect],
		token_endpoint_auth_method: 'none',
		grant_types: ['authorization_code', 'refresh_token'],
	})
	assert(reg.status === 201, 'ChatGPT-style client registered', reg.json)
	const { tokens, consentText } = await connect(browser, reg.json.client_id, chatgptRedirect, 'openid profile email')
	assert(consentText.includes('Limited access'), 'consent page says the grant is limited')
	assert(
		tokens.scope.split(' ').includes('kody:profile:chatgpt'),
		'ChatGPT client is forced into the chatgpt profile',
		tokens.scope,
	)
	const { client: profileMcp, names, tools } = await listToolNames(tokens.access_token)
	assert(!names.includes('search') && !names.includes('execute'), 'profile token does not list search/execute', names)
	if (requireTools) assert(names.length === 1 && names[0] === 'echo', 'profile token lists only profile tools', names)
	for (const tool of tools) assert(tool.annotations?.destructiveHint === false, 'profile tools are non-destructive')
	log('forced', `chatgpt.com redirect -> kody:profile:chatgpt, tools=[${names.join(',')}]`)

	// --- refused surfaces -------------------------------------------------------
	for (const name of ['execute', 'search', 'packageList', 'secretGet']) {
		const refused = await profileMcp.tool(name, name === 'execute' ? { code: 'export default () => 1' } : {})
		assert(
			refused.isError && refused.payload?.error === 'tool_not_allowed',
			`${name} is refused for a profile token`,
			refused.payload,
		)
	}
	const v1 = await bearerStatus('/v1/packages', tokens.access_token)
	assert(v1.status === 403, '/v1 refuses a profile token', { status: v1.status, body: v1.body })
	const api = await bearerStatus('/api/call/packageList', tokens.access_token, { method: 'POST', body: '{}' })
	assert(api.status === 403, '/api refuses a profile token', { status: api.status })
	const adminRoute = await bearerStatus('/admin/users', tokens.access_token)
	assert(adminRoute.status === 401 || adminRoute.status === 403, '/admin refuses a profile token', adminRoute.status)
	const userinfo = await bearerStatus('/oauth/userinfo', tokens.access_token)
	assert(userinfo.status === 200 && userinfo.body.sub, 'userinfo still answers a profile token', userinfo.status)
	log('refused', 'execute/search/other tools, /v1, /api, /admin')

	// --- bound tool runs its export with a server-set caller ----------------------
	if (names.includes('echo')) {
		const echoed = await profileMcp.tool('echo', { text: 'hi', caller: { via: 'spoofed', grantId: 'nope' } })
		assert(!echoed.isError && echoed.payload?.ok, 'profile tool runs', echoed.payload)
		const result = echoed.payload.result
		assert(result.text === 'hi', 'profile tool gets its arguments', result)
		assert(
			result.caller?.via === 'chatgpt' && result.caller.tool === 'echo' && result.caller.grantId?.startsWith('grant'),
			'caller context is set by the server, not the client',
			result.caller,
		)
		assert(!('logs' in echoed.payload) && !('gateway' in echoed.payload), 'profile result carries no run internals')
		log('call', 'echo ran its bound export; client-sent caller overwritten')
	}

	// --- refresh keeps the profile ------------------------------------------------
	const refreshed = await tokenRequest({
		grant_type: 'refresh_token',
		client_id: reg.json.client_id,
		refresh_token: tokens.refresh_token,
	})
	assert(refreshed.status === 200, 'profile refresh succeeded', refreshed.info)
	assert(refreshed.json.scope.includes('kody:profile:chatgpt'), 'refreshed scope keeps the profile', refreshed.info)
	const afterRefresh = await listToolNames(refreshed.json.access_token)
	assert(!afterRefresh.names.includes('execute'), 'refreshed token is still limited', afterRefresh.names)
	const refreshedExecute = await afterRefresh.client.tool('execute', { code: 'export default () => 1' })
	assert(refreshedExecute.payload?.error === 'tool_not_allowed', 'refreshed token still cannot execute')
	log('refresh', 'rotation keeps kody:profile:chatgpt')

	// --- opt-in profile never widens ----------------------------------------------
	const port = 40000 + Math.floor(Math.random() * 20000)
	const loopback = `http://127.0.0.1:${port}/callback`
	const optIn = await register({ client_name: 'Opt-in host', redirect_uris: [loopback] })
	const limited = await connect(browser, optIn.json.client_id, loopback, 'openid kody:profile:chatgpt')
	assert(limited.tokens.scope.includes('kody:profile:chatgpt'), 'a client may opt into a profile', limited.tokens.scope)
	const widened = await connect(browser, optIn.json.client_id, loopback, 'openid profile email')
	assert(widened.tokens.scope.includes('kody:profile:chatgpt'), 'asking again for full scope does not widen')
	const widenedList = await listToolNames(widened.tokens.access_token)
	assert(!widenedList.names.includes('execute'), 'the re-authorized token is still limited', widenedList.names)
	const unknown = await register({ client_name: 'Unknown profile host', redirect_uris: [loopback] })
	const unknownProfile = await connect(browser, unknown.json.client_id, loopback, 'openid kody:profile:nope')
	assert(!unknownProfile.tokens.scope.includes('kody:profile'), 'an unconfigured profile scope is dropped')
	log('narrow', 'opt-in profile sticks; unknown profile scopes dropped')

	// --- full grants unchanged ----------------------------------------------------
	const full = await listToolNames(unknownProfile.tokens.access_token)
	assert(
		full.names.includes('search') && full.names.includes('execute'),
		'full grant lists search + execute',
		full.names,
	)
	const ran = await full.client.run('export default async function main() { return 6 * 7 }')
	assert(ran === 42, 'full grant still executes', ran)
	const fullV1 = await bearerStatus('/v1/packages', unknownProfile.tokens.access_token)
	assert(fullV1.status === 200, 'full grant still reaches /v1', fullV1.status)
	log('full', 'normal OAuth client keeps search + execute + /v1')

	// --- audit --------------------------------------------------------------------
	const audit = await admin.audit({ action: 'mcp_profile.call', limit: 50 })
	const entries = audit.json.entries.filter((entry) => entry.action === 'mcp_profile.call')
	assert(
		entries.some((entry) => entry.details?.outcome === 'refused'),
		'refused profile calls are audited',
		entries,
	)
	if (names.includes('echo')) {
		assert(
			entries.some((entry) => entry.target === 'echo' && entry.details?.outcome === 'ok'),
			'ok calls audited',
		)
	}
	const auditText = JSON.stringify(entries)
	assert(!auditText.includes('mcpat_') && !auditText.includes('"hi"'), 'audit holds no tokens or arguments')
	log('audit', `${entries.length} mcp_profile.call entries, no arguments or tokens`)
}
