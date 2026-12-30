import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { Env } from '../env.ts'
import { forwardedTarget, forwarderRefusal } from '../../tools/egress-test-fixture.ts'

const workerModule = `export class WorkerEntrypoint {
	constructor(ctx, env) { this.ctx = ctx; this.env = env }
}
export class DurableObject {}`
const hooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		return specifier === 'cloudflare:workers'
			? { url: `data:text/javascript,${encodeURIComponent(workerModule)}`, shortCircuit: true }
			: nextResolve(specifier, context)
	},
})
const { FetchGateway } = await import('./fetch-gateway.ts')
hooks.deregister()

// Fixture values only. Nothing here is a real credential.
const VALUES: Record<string, string> = { fakeKey: 'FAKE-KEY-VALUE-1', otherKey: 'FAKE-OTHER-VALUE-2' }
const own = 'a.example.com'
const other = 'b.example.com'
const place = (name: string) => '{'.repeat(2) + `secret:${name}` + '}'.repeat(2)

type Seen = { url: string; headers: Headers; body: string | null }
type Upstream = (url: URL) => Response

function stubNetwork(t: test.TestContext, upstream: Upstream = () => new Response('ok')) {
	const seen: Array<Seen> = []
	t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = forwardedTarget(input, init)
		const refusal = forwarderRefusal(url.hostname, ['93.184.216.34'], [])
		if (refusal) return refusal
		const body = init?.body == null ? null : new TextDecoder().decode(init.body as ArrayBuffer)
		seen.push({ url: url.href, headers: new Headers(init?.headers), body })
		return upstream(url)
	})
	return seen
}

function makeGateway(policy: unknown, packageName: string | null = null) {
	const events: Array<Record<string, unknown>> = []
	const userCell = {
		async secretHostList() {
			return [{ host: own }, { host: other }]
		},
		async secretResolveValues(input: { names: Array<{ name: string }> }) {
			return {
				values: Object.fromEntries(input.names.map((n) => [n.name, VALUES[n.name] ?? 'x'])),
				missing: [],
				locked: [],
			}
		},
		async runRecordGatewayEvent(input: { event: Record<string, unknown> }) {
			events.push(input.event)
		},
	}
	const env = {
		KODY_PUBLIC_URL: 'https://cell.example.test',
		USER: { getByName: () => userCell },
		...(policy === undefined
			? {}
			: { KODY_SECRET_POLICY: typeof policy === 'string' ? policy : JSON.stringify(policy) }),
	} as unknown as Env
	const ctx = { props: { userId: 'fixture-user', packageName }, waitUntil() {} } as unknown as ExecutionContext
	return { gateway: new FetchGateway(ctx, env), events }
}

const request = (host: string, init: RequestInit = {}) =>
	new Request(`https://${host}/x`, {
		headers: {
			'x-kody-run': 'run-fixture',
			'x-api-key': place('fakeKey'),
			...(init.headers as Record<string, string>),
		},
		...init,
		...({} as object),
	})
const policy = (extra: object = {}) => ({
	mode: 'enforce',
	secrets: { fakeKey: { hosts: [own], places: ['header'] }, otherKey: { hosts: [other] } },
	...extra,
})

test('baseline without a policy: a saved key goes to any approved host (today)', async (t) => {
	const seen = stubNetwork(t)
	const { gateway } = makeGateway(undefined)
	assert.equal((await gateway.fetch(request(other))).status, 200)
	assert.equal(seen[0]?.headers.get('x-api-key'), VALUES.fakeKey)
})

test('1. a key sent to its own host works', async (t) => {
	const seen = stubNetwork(t)
	const { gateway } = makeGateway(policy())
	const res = await gateway.fetch(request(own))
	assert.equal(res.status, 200)
	assert.equal(seen.length, 1)
	assert.equal(seen[0]?.headers.get('x-api-key'), VALUES.fakeKey)
})

test('2. the same key to another approved host is refused and nothing is sent', async (t) => {
	const seen = stubNetwork(t)
	const { gateway } = makeGateway(policy())
	const res = await gateway.fetch(request(other))
	assert.equal(res.status, 403)
	const body = (await res.json()) as { error: string; message: string }
	assert.equal(body.error, 'secret_policy_denied')
	assert.match(body.message, /fakeKey:host/)
	assert.equal(JSON.stringify(body).includes(VALUES.fakeKey!), false)
	assert.deepEqual(seen, [])
})

test('3. a redirect to another approved host does not carry the key', async (t) => {
	const seen = stubNetwork(t, (url) =>
		url.hostname === own
			? new Response(null, { status: 302, headers: { location: `https://${other}/landed` } })
			: new Response('landed'),
	)
	const { gateway, events } = makeGateway(policy())
	const res = await gateway.fetch(request(own))
	assert.equal(res.status, 200)
	assert.equal(seen.length, 2)
	assert.equal(seen[0]?.headers.get('x-api-key'), VALUES.fakeKey)
	assert.equal(seen[1]?.url, `https://${other}/landed`)
	assert.equal(seen[1]?.headers.get('x-api-key'), null)
	assert.ok(events.some((e) => String(e.reason).startsWith('placeholder_headers_dropped:secret_policy_denied')))
	assert.equal(
		[...(seen[1]?.headers.values() ?? [])].some((v) => v.includes(VALUES.fakeKey!)),
		false,
	)
})

test('3b. a redirect that carries the key in its URL is denied, not sent', async (t) => {
	const seen = stubNetwork(t, (url) =>
		url.hostname === own
			? new Response(null, { status: 302, headers: { location: `https://${other}/?k=${place('fakeKey')}` } })
			: new Response('landed'),
	)
	const { gateway } = makeGateway(policy({ secrets: { fakeKey: { hosts: [own] } } }))
	const res = await gateway.fetch(request(own))
	assert.equal(res.status, 403)
	assert.equal(seen.length, 1)
})

test('4. report mode sends as before and logs what enforce would block', async (t) => {
	const seen = stubNetwork(t)
	const warned: Array<string> = []
	t.mock.method(console, 'warn', (line: string) => void warned.push(line))
	const { gateway, events } = makeGateway(policy({ mode: 'report' }))
	assert.equal((await gateway.fetch(request(other))).status, 200)
	assert.equal(seen[0]?.headers.get('x-api-key'), VALUES.fakeKey)
	assert.ok(
		events.some(
			(e) => e.outcome === 'injected' && String(e.reason).startsWith('secret_policy_would_block:fakeKey:host'),
		),
	)
	assert.match(warned.join('\n'), /"kody_secret_policy":"would_block"/)
	assert.equal(warned.join('\n').includes(VALUES.fakeKey!), false)
})

test('5. places: a header-only key is refused in a body or URL', async (t) => {
	const seen = stubNetwork(t)
	const { gateway } = makeGateway(policy())
	const inBody = new Request(`https://${own}/x`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ note: place('fakeKey') }),
	})
	const res = await gateway.fetch(inBody)
	assert.equal(res.status, 403)
	assert.match(((await res.json()) as { message: string }).message, /fakeKey:place:body/)
	assert.equal((await gateway.fetch(new Request(`https://${own}/x?k=${place('fakeKey')}`))).status, 403)
	assert.deepEqual(seen, [])
})

test('6. packages: only the listed package may use the key; ad hoc code is refused', async (t) => {
	const seen = stubNetwork(t)
	const rule = { secrets: { fakeKey: { hosts: [own], packages: ['@fixture/needs-it'] } } }
	const adHoc = await makeGateway(policy(rule), null).gateway.fetch(request(own))
	assert.equal(adHoc.status, 403)
	assert.match(((await adHoc.json()) as { message: string }).message, /fakeKey:ad_hoc/)
	const wrong = await makeGateway(policy(rule), '@fixture/other').gateway.fetch(request(own))
	assert.equal(wrong.status, 403)
	const right = await makeGateway(policy(rule), '@fixture/needs-it').gateway.fetch(request(own))
	assert.equal(right.status, 200)
	assert.equal(seen.length, 1)
})

test('7. an unlisted secret follows "unlisted"; a broken policy fails closed', async (t) => {
	const seen = stubNetwork(t)
	const only = { fakeKey: { hosts: [own] } }
	const unlistedRequest = new Request(`https://${own}/x`, { headers: { 'x-api-key': place('otherKey') } })
	assert.equal((await makeGateway(policy({ secrets: only })).gateway.fetch(unlistedRequest.clone())).status, 200)
	assert.equal(
		(await makeGateway(policy({ secrets: only, unlisted: 'deny' })).gateway.fetch(unlistedRequest.clone())).status,
		403,
	)
	const broken = await makeGateway('{"mode": "enforce"').gateway.fetch(request(own))
	assert.equal(broken.status, 403)
	assert.equal(((await broken.json()) as { error: string }).error, 'secret_policy_invalid')
	assert.equal(seen.length, 1)
})

test('8. requests without a placeholder are not touched by the policy', async (t) => {
	const seen = stubNetwork(t)
	const { gateway } = makeGateway(policy({ unlisted: 'deny' }))
	assert.equal((await gateway.fetch(new Request(`https://${other}/plain`))).status, 200)
	assert.equal(seen.length, 1)
})

test('9. provider-backed refs are covered (refusal path), and an empty host list means never injected', async (t) => {
	const seen = stubNetwork(t)
	const ref = 'secret/1password:vaults/v/items/i/fields/f'
	const refRequest = (host: string) =>
		new Request(`https://${host}/x`, { headers: { authorization: 'Bearer ' + '{'.repeat(2) + ref + '}'.repeat(2) } })
	const rules = { secrets: { [ref]: { hosts: [own] }, fakeKey: { hosts: [] } } }
	// The allowed path resolves the ref through a sealed provider run, which the core smoke suite covers; here only the refusals.
	const wrongHost = await makeGateway(policy(rules)).gateway.fetch(refRequest(other))
	assert.equal(wrongHost.status, 403)
	assert.equal(((await wrongHost.json()) as { error: string }).error, 'secret_policy_denied')
	const adHocRef = await makeGateway(policy({ secrets: {}, unlisted: 'deny' })).gateway.fetch(refRequest(own))
	assert.equal(adHocRef.status, 403)
	assert.equal((await makeGateway(policy(rules)).gateway.fetch(request(own))).status, 403)
	assert.deepEqual(seen, [])
})
