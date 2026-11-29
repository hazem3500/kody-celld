import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	forcedProfileForClient,
	grantScopeFor,
	parseToolProfiles,
	profileFromScope,
	profileTools,
} from './tool-profiles.ts'

const config = {
	profiles: {
		chatgpt: {
			description: 'ChatGPT tools',
			tools: [
				{
					name: 't3_start',
					description: 'Start a thread',
					package: '@oz/chatgpt',
					export: 't3_start',
					inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
					annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
				},
			],
		},
	},
}

describe('tool profiles config', () => {
	it('parses JSON and base64 JSON; tools are never destructive', () => {
		for (const raw of [JSON.stringify(config), btoa(JSON.stringify(config))]) {
			const parsed = parseToolProfiles(raw)
			assert.equal(parsed.error, null)
			const [tool] = profileTools(parsed, 'chatgpt')
			assert.equal(tool?.packageName, '@oz/chatgpt')
			assert.equal(tool?.exportName, 't3_start')
			assert.equal(tool?.annotations.destructiveHint, false)
			assert.equal(tool?.annotations.openWorldHint, true)
		}
	})

	it('fails closed on a broken config or reserved tool names', () => {
		assert.equal(parseToolProfiles(undefined).profiles.size, 0)
		const broken = parseToolProfiles('{not json')
		assert.match(broken.error!, /KODY_MCP_TOOL_PROFILES/)
		assert.equal(broken.profiles.size, 0)
		for (const name of ['execute', 'search']) {
			const reserved = parseToolProfiles(
				JSON.stringify({ profiles: { chatgpt: { tools: [{ ...config.profiles.chatgpt.tools[0], name }] } } }),
			)
			assert.match(reserved.error!, /reserved/)
			assert.equal(reserved.profiles.size, 0, 'one bad tool drops the whole config')
		}
		const noPackage = parseToolProfiles(
			JSON.stringify({ profiles: { chatgpt: { tools: [{ name: 'x', description: 'x', package: 'nope' }] } } }),
		)
		assert.match(noPackage.error!, /package/)
		assert.deepEqual(profileTools(noPackage, 'chatgpt'), [])
	})
})

describe('forced profiles and scopes', () => {
	it('forces ChatGPT/OpenAI redirect hosts into the chatgpt profile', () => {
		for (const uri of [
			'https://chatgpt.com/connector_platform_oauth_redirect',
			'https://chat.openai.com/aip/g-123/oauth/callback',
			'https://platform.openai.com/apps-manage/oauth',
			'https://CHATGPT.com./cb',
		]) {
			assert.equal(forcedProfileForClient({ redirectUris: ['http://127.0.0.1:9/cb', uri] }), 'chatgpt', uri)
		}
		for (const uri of ['https://notchatgpt.com/cb', 'https://openai.com.evil.example/cb', 'cursor://cb', '::bad']) {
			assert.equal(forcedProfileForClient({ redirectUris: [uri] }), null, uri)
		}
	})

	it('reads profile scopes and flags conflicts', () => {
		assert.equal(profileFromScope('openid profile email'), null)
		assert.equal(profileFromScope('openid kody:profile:chatgpt'), 'chatgpt')
		assert.equal(profileFromScope('kody:profile:a kody:profile:b'), '!conflict')
		assert.equal(profileFromScope('openid kody:profile:'), '!conflict')
	})

	it('grants exactly the profile for forced clients and only configured opt-ins', () => {
		const profiles = parseToolProfiles(JSON.stringify(config))
		const chatgpt = { redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }
		const other = { redirectUris: ['http://127.0.0.1:9/cb'] }
		assert.deepEqual(grantScopeFor({ baseScope: 'openid', requestedScope: 'openid', client: chatgpt, profiles }), {
			scope: 'openid kody:profile:chatgpt',
			profile: 'chatgpt',
		})
		// Forced even with no profiles configured (then it simply has no tools).
		assert.equal(
			grantScopeFor({ baseScope: '', requestedScope: null, client: chatgpt, profiles: parseToolProfiles(undefined) })
				.profile,
			'chatgpt',
		)
		assert.equal(
			grantScopeFor({ baseScope: 'openid', requestedScope: 'openid kody:profile:chatgpt', client: other, profiles })
				.profile,
			'chatgpt',
		)
		assert.deepEqual(
			grantScopeFor({ baseScope: 'openid', requestedScope: 'openid kody:profile:nope', client: other, profiles }),
			{ scope: 'openid', profile: null },
		)
	})
})
