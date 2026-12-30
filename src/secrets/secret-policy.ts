import { hostMatchesApproval } from './host-policy.ts'
import { collectPlaceholders } from './placeholders.ts'

/**
 * Operator-side policy for saved secrets, read from the KODY_SECRET_POLICY
 * environment variable (JSON). Sandbox code cannot read or change it. A saved
 * secret named here may only be injected
 *  - into the listed hosts (exact name, or `*.example.com` one label deep),
 *  - from the listed places in the request (`header`, `url`, `body`; default all),
 *  - by the listed packages (`packages`; ad hoc execute code is refused unless `adHoc: true`).
 * `mode: "report"` lets every request through and only records what enforce would have refused.
 */
export type SecretPlace = 'header' | 'url' | 'body'
export type SecretRule = {
	hosts: Array<string>
	places?: Array<SecretPlace>
	packages?: Array<string>
	adHoc?: boolean
}
export type SecretPolicy = {
	mode: 'report' | 'enforce'
	unlisted: 'allow' | 'deny'
	secrets: Record<string, SecretRule>
}
export type PolicyViolation = {
	name: string
	reason: 'host' | 'place' | 'package' | 'unlisted' | 'ad_hoc'
	place?: SecretPlace
}

const allPlaces: ReadonlyArray<SecretPlace> = ['header', 'url', 'body']

export class SecretPolicyError extends Error {}

/** `undefined` or an empty value means no policy. Anything else that does not parse is an error the caller must fail closed on. */
export function parseSecretPolicy(raw: string | undefined | null): SecretPolicy | null {
	if (raw === undefined || raw === null || raw.trim() === '') return null
	let json: unknown
	try {
		json = JSON.parse(raw)
	} catch {
		throw new SecretPolicyError('KODY_SECRET_POLICY is not valid JSON.')
	}
	if (typeof json !== 'object' || json === null || Array.isArray(json))
		throw new SecretPolicyError('KODY_SECRET_POLICY must be an object.')
	const object = json as { mode?: unknown; unlisted?: unknown; secrets?: unknown }
	if (object.mode !== 'report' && object.mode !== 'enforce')
		throw new SecretPolicyError('mode must be "report" or "enforce".')
	const unlisted = object.unlisted === undefined ? 'allow' : object.unlisted
	if (unlisted !== 'allow' && unlisted !== 'deny') throw new SecretPolicyError('unlisted must be "allow" or "deny".')
	if (typeof object.secrets !== 'object' || object.secrets === null || Array.isArray(object.secrets)) {
		throw new SecretPolicyError('secrets must be an object of name -> rule.')
	}
	const secrets: Record<string, SecretRule> = {}
	for (const [name, value] of Object.entries(object.secrets)) {
		const rule = (value ?? {}) as Partial<SecretRule>
		const strings = (list: unknown): list is Array<string> =>
			Array.isArray(list) && list.every((x) => typeof x === 'string' && x.length > 0)
		if (!strings(rule.hosts))
			throw new SecretPolicyError(`${name}: hosts must be a list (empty means never injected into a request).`)
		if (rule.places !== undefined && !(strings(rule.places) && rule.places.every((p) => allPlaces.includes(p))))
			throw new SecretPolicyError(`${name}: places must be a subset of header, url, body.`)
		if (rule.packages !== undefined && !strings(rule.packages))
			throw new SecretPolicyError(`${name}: packages must be a list of names.`)
		secrets[name] = {
			hosts: rule.hosts.map((h) => h.trim().toLowerCase()),
			...(rule.places ? { places: rule.places } : {}),
			...(rule.packages ? { packages: rule.packages } : {}),
			...(rule.adHoc === true ? { adHoc: true } : {}),
		}
	}
	return { mode: object.mode, unlisted, secrets }
}

/** Which `{{secret:…}}` / `{{secret-basic:…}}` / `{{secret/provider:ref}}` names sit in which part of the request. */
export function secretPlaces(parts: { url: string; headers: string; body: string | null }) {
	const found = new Map<string, Set<SecretPlace>>()
	const add = (place: SecretPlace, text: string | null) => {
		if (!text) return
		const refs = collectPlaceholders(text)
		const names = [
			...refs.secrets.map((s) => s.name),
			...refs.basic.flatMap((b) => [b.username, b.password]),
			// Provider-backed refs are keyed `secret/<provider>:<ref>`.
			...refs.providerSecrets.map((s) => `secret/${s.provider}:${s.ref}`),
		]
		for (const name of names) found.set(name, (found.get(name) ?? new Set<SecretPlace>()).add(place))
	}
	add('url', parts.url)
	add('header', parts.headers)
	add('body', parts.body)
	return found
}

export function secretPolicyViolations(
	policy: SecretPolicy,
	input: { host: string; packageName: string | null; places: Map<string, Set<SecretPlace>> },
): Array<PolicyViolation> {
	const out: Array<PolicyViolation> = []
	for (const [name, where] of input.places) {
		const rule = policy.secrets[name]
		if (!rule) {
			if (policy.unlisted === 'deny') out.push({ name, reason: 'unlisted' })
			continue
		}
		if (!rule.hosts.some((h) => hostMatchesApproval(input.host, h))) out.push({ name, reason: 'host' })
		if (rule.places)
			for (const place of where) if (!rule.places.includes(place)) out.push({ name, reason: 'place', place })
		if (rule.packages) {
			if (input.packageName === null) {
				if (rule.adHoc !== true) out.push({ name, reason: 'ad_hoc' })
			} else if (!rule.packages.includes(input.packageName)) out.push({ name, reason: 'package' })
		}
	}
	return out
}
