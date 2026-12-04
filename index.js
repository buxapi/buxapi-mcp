#!/usr/bin/env node
/*
 * BuxAPI MCP server.
 *
 * Gives an AI coding assistant real tools against the BuxAPI REST API, so a
 * developer can say "create a test invoice for $2 payable in USDC on Base" and
 * have it happen, or paste a webhook that will not verify and have the
 * assistant check the signature byte for byte instead of guessing.
 *
 * Transport is stdio: newline-delimited JSON-RPC 2.0, one message per line.
 * That is the whole of MCP's stdio transport, which is why this has no
 * dependencies. The official SDK would pull a tree into a package whose entire
 * job is to make twelve HTTP calls, and a version skew inside it is a class of
 * bug this file cannot have.
 *
 * SAFETY. Sends move real money and are irreversible. They are NOT exposed
 * unless the server is started with --allow-sends, because an assistant that
 * misreads a decimal place should not be able to empty a wallet. Everything
 * else is a read, creates an invoice (costs nothing, expires on its own), or
 * flips the wallet's transparency page, which publishes balances and moves
 * nothing.
 *
 * Configure it in your assistant's MCP config:
 *
 *   {
 *     "mcpServers": {
 *       "buxapi": {
 *         "command": "npx",
 *         "args": ["-y", "@buxapi/mcp"],
 *         "env": { "BUXAPI_SECRET_KEY": "bux_sec_..." }
 *       }
 *     }
 *   }
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { createInterface } from 'node:readline'

const VERSION = '1.4.1'

// Protocol versions this server knows how to speak. The client names one in
// initialize; we echo it back when we know it, and otherwise answer with our
// newest, which is what the spec asks for.
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_PROTOCOL = '2025-06-18'

const API_BASE = (process.env.BUXAPI_BASE_URL || 'https://buxapi.com').replace(/\/+$/, '')
const SECRET_KEY = (process.env.BUXAPI_SECRET_KEY || '').trim()
const ALLOW_SENDS = process.argv.includes('--allow-sends')

const REQUEST_TIMEOUT_MS = 30_000

// Anything written to stdout that is not a JSON-RPC message corrupts the
// stream and the client disconnects. Diagnostics go to stderr, always.
const warn = (...args) => console.error('[buxapi-mcp]', ...args)

// --- HTTP ------------------------------------------------------------------

// The shared transport. The authorization header is handed in by the two
// wrappers below rather than read from the environment here, so a public read
// can never send the key by accident and a bearer call can never forget it.
const request = async (method, path, body, authorization) => {
	let response
	try {
		response = await fetch(API_BASE + path, {
			method,
			headers: {
				...(authorization ? { authorization } : {}),
				accept: 'application/json',
				'user-agent': `buxapi-mcp/${VERSION}`,
				...(body ? { 'content-type': 'application/json' } : {})
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		})
	} catch (err) {
		return { ok: false, error: `Could not reach ${API_BASE}: ${err.message}` }
	}

	const text = await response.text()
	let parsed = null
	if (text) {
		try {
			parsed = JSON.parse(text)
		} catch {
			return { ok: false, error: `Unreadable response (HTTP ${response.status})` }
		}
	}

	if (!response.ok) {
		const detail = parsed?.error ?? {}
		// The API's messages are specific and actionable, so they are passed
		// through rather than replaced with a generic failure.
		return {
			ok: false,
			error: `${detail.code ?? 'error'} (HTTP ${response.status}): ${detail.message ?? 'request failed'}`
		}
	}

	return { ok: true, data: parsed }
}

// Bearer calls: everything that reads or changes the configured wallet.
const call = (method, path, body) => {
	if (!SECRET_KEY) {
		return {
			ok: false,
			error:
				'BUXAPI_SECRET_KEY is not set. Add it to the env block of this server in your MCP config. ' +
				'It is the bux_sec_ key from wallet creation.'
		}
	}
	return request(method, path, body, `Bearer ${SECRET_KEY}`)
}

// The unauthenticated /v1 reads (rates, network fees, a wallet's transparency
// page). No key is sent and none is required, so a server configured only to
// look things up still answers them.
const publicCall = (method, path, body) => request(method, path, body, null)

// --- Tools -----------------------------------------------------------------

const str = (description) => ({ type: 'string', description })
const int = (description) => ({ type: 'integer', description })

const TOOLS = [
	{
		name: 'get_wallet',
		description:
			'Read the wallet the configured key belongs to: public key, settlement mode, balances, activated chain and token pairs, webhook URL, and whether its transparency page is published (transparency_public, transparency_url). Start here to confirm the key works.',
		inputSchema: { type: 'object', properties: {} },
		run: () => call('GET', '/v1/wallet')
	},
	{
		// Public read: /v1/rates takes no key, so none is sent.
		name: 'list_chains',
		description:
			'Live USD spot rates per symbol ({ base: "usd", rates: { symbol: number | null }, updated_at }). Stablecoins are exactly 1; a feed that is down nulls its own symbol. Prices only: this does not say which pairs are enabled. The pair set is the chain matrix (btc, ltc, base, eth, polygon, bsc, solana) filtered by the wallet activated_tokens from get_wallet.',
		inputSchema: { type: 'object', properties: {} },
		run: () => publicCall('GET', '/v1/rates')
	},
	{
		// Public read, like the endpoint: no key needed.
		name: 'get_network_fees',
		description:
			'Live per-pair network fee estimates in USD cents: what a deposit of that pair is charged at credit time to cover its sweep, and what an invoice quote adds on top for the payer. A pair whose chain RPC or price feed is down reports usd_cents null. Estimates only: the fee actually charged is locked at credit time.',
		inputSchema: { type: 'object', properties: {} },
		run: () => publicCall('GET', '/v1/network-fees')
	},
	{
		name: 'create_invoice',
		description:
			'Create an invoice and get its hosted checkout URL. amount is USD cents (2500 = $25.00). Per-token quotes include the estimated network fee on top of the USD amount, so quoted token amounts exceed a plain amount times rate conversion: the payer covers the sweep. Safe to use for testing: an invoice costs nothing and expires on its own. Reusing an order_id returns the ORIGINAL invoice instead of creating a second.',
		inputSchema: {
			type: 'object',
			properties: {
				amount: int('USD cents. 2500 means $25.00. Minimum 100.'),
				accepted: {
					type: 'array',
					items: { type: 'string' },
					description:
						'Optional chain:token pairs, e.g. ["base:usdc","solana:usdc"]. Omit to accept everything activated on the wallet.'
				},
				order_id: str('Your own reference. Unique per wallet, and the key to idempotency.'),
				expires_in: int('Seconds, 60 to 86400. Pairs including a volatile coin are capped at 3600.'),
				success_url: str('Where the payer goes after paying.'),
				cancel_url: str('Where the payer goes if they abandon.'),
				webhook_url: str('Overrides the wallet default for this invoice only.'),
				metadata: { type: 'object', description: 'Arbitrary JSON returned on every webhook for this invoice.' }
			},
			required: ['amount']
		},
		run: (args) => call('POST', '/v1/invoices', { currency: 'usd', ...args })
	},
	{
		name: 'get_invoice',
		description: 'Read one invoice: status, quotes, what has been received so far, expiry.',
		inputSchema: {
			type: 'object',
			properties: { id: str('Invoice id, inv_...') },
			required: ['id']
		},
		run: (args) => call('GET', `/v1/invoices/${encodeURIComponent(args.id)}`)
	},
	{
		name: 'list_invoices',
		description: 'Recent invoices, newest first. Filter by status to find what is open or what expired.',
		inputSchema: {
			type: 'object',
			properties: {
				status: {
					type: 'string',
					enum: ['pending', 'detected', 'paid', 'partially_paid', 'overpaid', 'expired'],
					description: 'Optional status filter.'
				},
				cursor: str('Opaque cursor from a previous page.')
			}
		},
		run: (args) => call('GET', '/v1/invoices' + queryString(args))
	},
	{
		name: 'cancel_invoice',
		description: 'Cancel an unpaid invoice. An invoice that has already been paid cannot be cancelled.',
		inputSchema: {
			type: 'object',
			properties: { id: str('Invoice id, inv_...') },
			required: ['id']
		},
		run: (args) => call('POST', `/v1/invoices/${encodeURIComponent(args.id)}/cancel`)
	},
	{
		name: 'create_address',
		description:
			'Allocate a permanent deposit address. Use for account balances and donations, where there is no fixed amount. One evm address receives on Base, Ethereum, Polygon and BNB Chain; solana is separate; utxo takes one derivation index and returns a Bitcoin address and a Litecoin address together (btc_address and ltc_address, with address set to the Bitcoin one).',
		inputSchema: {
			type: 'object',
			properties: {
				family: {
					type: 'string',
					enum: ['evm', 'solana', 'utxo'],
					description: 'Address family. utxo covers Bitcoin and Litecoin in one allocation.'
				},
				label: str('Your own label, e.g. a user id. Deposits to the address carry it back as address_label.'),
				callback_url: str('Webhook URL for deposits to this address specifically.'),
				idempotency_key: str(
					'Optional, up to 100 characters, unique per wallet and family. Calling again with the same key returns the same address (with idempotent_replay true) instead of allocating another, so a retry after a timeout is safe.'
				)
			},
			required: ['family']
		},
		run: (args) => call('POST', '/v1/addresses', args)
	},
	{
		name: 'list_addresses',
		description:
			'Deposit addresses allocated to this wallet. Without a family filter the pages walk evm, then solana, then utxo; utxo rows carry btc_address and ltc_address.',
		inputSchema: {
			type: 'object',
			properties: {
				family: { type: 'string', enum: ['evm', 'solana', 'utxo'] },
				cursor: str('Opaque cursor from a previous page.')
			}
		},
		run: (args) => call('GET', '/v1/addresses' + queryString(args))
	},
	{
		name: 'list_deposits',
		description:
			'Deposits seen for this wallet, newest first, with status, the credited amount and the fees taken. Use credited_amount, not amount_raw: the network fee (network_fee_amount, the sweep cost; zero for native ETH and BNB, Bitcoin and Litecoin, about 0.00001 SOL for a SOL deposit) and the platform fee (fee_amount, taken on the amount after the network fee; 0.5% by default, the wallet rate is fee_bps in get_wallet) are already out of it. tx_hash_synthetic is true when tx_hash is a marker and not a real hash (native ETH and BNB only): build no explorer link then. A token deposit below about 1.2x the network fee stays uncredited until gas falls. Each row carries the receiving address, its address_label, and credited_usd_cents: what the credit was worth in USD cents at the moment it was made (null if no price was available then), the figure to credit a dollar balance with. Filter by status, chain or address, alone or together.',
		inputSchema: {
			type: 'object',
			properties: {
				status: str(
					'One status or several separated by commas: detected, confirmed, credited, swept, orphaned. "credited,swept" is every deposit that can be credited.'
				),
				chain: { type: 'string', enum: ['base', 'eth', 'polygon', 'bsc', 'solana', 'btc', 'ltc'] },
				address: str('Only deposits received on this deposit address.'),
				cursor: str('Opaque cursor from a previous page.')
			}
		},
		run: (args) => call('GET', '/v1/deposits' + queryString(args))
	},
	{
		name: 'get_deposit',
		description: 'One deposit by id, with its status, the credited amount, the fees taken and the address it arrived on.',
		inputSchema: {
			type: 'object',
			properties: { id: str('Deposit id, a decimal string such as "8842".') },
			required: ['id']
		},
		run: (args) => call('GET', `/v1/deposits/${encodeURIComponent(args.id)}`)
	},
	{
		name: 'list_transactions',
		description: 'The wallet ledger: every credit and debit with its reason. This is the audit trail.',
		inputSchema: {
			type: 'object',
			properties: { cursor: str('Opaque cursor from a previous page.') }
		},
		run: (args) => call('GET', '/v1/transactions' + queryString(args))
	},
	{
		name: 'list_sends',
		description: 'Outgoing sends and their on-chain status. Read-only, available whether or not sends are enabled.',
		inputSchema: {
			type: 'object',
			properties: { cursor: str('Opaque cursor from a previous page.') }
		},
		run: (args) => call('GET', '/v1/sends' + queryString(args))
	},
	{
		name: 'get_send',
		description:
			'One send by id: its status (queued, sending, sent, confirmed or failed), the amount, what was debited, the network fee and the transaction hash once broadcast. Read-only, available whether or not sends are enabled.',
		inputSchema: {
			type: 'object',
			properties: { id: str('Send id, a decimal string such as "512".') },
			required: ['id']
		},
		run: (args) => call('GET', `/v1/sends/${encodeURIComponent(args.id)}`)
	},
	{
		// Read-only: quotes a fee, moves nothing, so it is available whether or
		// not sends are enabled.
		name: 'get_send_fee',
		description:
			'Quote the network fee a send of a chain:token pair would be charged right now, using the same estimator POST /v1/send uses. Returns the fee in the debit asset, a USD cents display figure (null if the price feed is down), the current debit balance and what an amount of "max" would resolve to. An estimate: the fee actually charged is computed at send time. Moves nothing, so it is safe without --allow-sends.',
		inputSchema: {
			type: 'object',
			properties: {
				chain: { type: 'string', enum: ['base', 'eth', 'polygon', 'bsc', 'solana', 'btc', 'ltc'] },
				token: str('Token symbol, e.g. usdc. On btc and ltc the token is the coin itself (btc, ltc).'),
				to_address: str(
					'Optional destination. Worth passing on Solana, where an existing recipient token account avoids ATA rent.'
				)
			},
			required: ['chain', 'token']
		},
		run: (args) => call('GET', '/v1/send-fee' + queryString(args))
	},
	{
		// Settings only. settlement_mode is left out on purpose: it decides
		// what every balance IS, and an assistant should not flip it as a side
		// effect of setting up webhooks. transparency has its own tool below.
		name: 'update_wallet',
		description:
			'Change the wallet settings an integration needs before it can receive events: webhook_url (where every event is delivered, a public http(s) URL; pass null to clear it), label, and activated_tokens (which chain:token pairs invoices, the checkout and sends may use; null means every supported pair). Send only the fields to change. Moves no money. Returns the wallet as GET /v1/wallet reports it afterwards. Follow it with test_webhook to prove the endpoint.',
		inputSchema: {
			type: 'object',
			properties: {
				webhook_url: {
					type: ['string', 'null'],
					description: 'Public http(s) URL for this wallet\'s events. localhost and private addresses are refused: use a tunnel in development.'
				},
				label: { type: ['string', 'null'], description: 'Free text, up to 100 characters.' },
				activated_tokens: {
					type: ['object', 'null'],
					description:
						'Map of chain key to lowercase token symbols, e.g. {"base":["usdc"],"ltc":["ltc"]}. null activates everything.',
					additionalProperties: { type: 'array', items: { type: 'string' } }
				}
			}
		},
		run: async (args) => {
			const patch = {}
			for (const field of ['webhook_url', 'label', 'activated_tokens']) {
				if (args[field] !== undefined) patch[field] = args[field]
			}
			if (!Object.keys(patch).length) {
				return { ok: false, error: 'Nothing to update: pass webhook_url, label or activated_tokens.' }
			}
			const patched = await call('PATCH', '/v1/wallet', patch)
			if (!patched.ok) return patched
			return call('GET', '/v1/wallet')
		}
	},
	{
		name: 'test_webhook',
		description:
			'Ask BuxAPI to deliver a signed test event to the wallet webhook URL. Without a type it is a plain "test" event: the fastest way to prove an endpoint is reachable and that signature verification works. With a type it is a sample deposit or send in the real event shape, for a record that never existed, which is how to exercise a handler without funds and to test a failed send. A sample is delivered as test.<type> (for example test.deposit.confirmed), with "test": true and the record id "0", never under the real event name: route test.* names to the handler in a development build only, and never credit anything from one. Moves no money.',
		inputSchema: {
			type: 'object',
			properties: {
				type: {
					type: 'string',
					enum: ['deposit.detected', 'deposit.confirmed', 'send.sent', 'send.confirmed', 'send.failed'],
					description: 'The event to sample. Omit for the plain test event.'
				},
				address: str(
					'Deposit samples: one of the wallet\'s own deposit addresses. The sample takes its label, its callback_url and its coin.'
				),
				chain: str('Deposit samples: the chain the sample arrives on. Default base, or the coin of a Bitcoin or Litecoin address.'),
				token: str(
					'Deposit samples: the token. A native eth or bnb sample carries the marker hash and tx_hash_synthetic true.'
				),
				priced: { type: 'boolean', description: 'Deposit samples: false leaves credited_usd_cents null.' },
				idempotency_key: str('Send samples: echoed in the body.'),
				fee_refunded: {
					type: 'boolean',
					description:
						'send.failed samples: false shows a send that was broadcast and reverted (fee kept). The default shows one that never went out (fee refunded).'
				}
			}
		},
		run: (args) => {
			const body = {}
			for (const field of ['type', 'address', 'chain', 'token', 'priced', 'idempotency_key', 'fee_refunded']) {
				if (args?.[field] !== undefined && args[field] !== '') body[field] = args[field]
			}
			return call('POST', '/v1/webhook-test', body)
		}
	},
	{
		// Local, no network. This is the tool that saves the most time in
		// practice: "my signature check fails" is nearly always the raw body
		// being re-serialised, and this shows that in one call.
		name: 'verify_webhook_signature',
		description:
			'Check a webhook signature locally, without calling the API. Paste the exact raw body and the X-Buxapi-Signature header. Reports whether it verifies and, when it does not, why. Nothing is transmitted.',
		inputSchema: {
			type: 'object',
			properties: {
				raw_body: str('The request body EXACTLY as received, byte for byte, before any JSON parsing.'),
				signature_header: str('The X-Buxapi-Signature value, e.g. "t=1786012800,v1=7d3a..."'),
				webhook_secret: str('The whsec_ value from wallet creation.'),
				tolerance_seconds: int('Replay window. Default 300.')
			},
			required: ['raw_body', 'signature_header', 'webhook_secret']
		},
		run: async (args) => ({ ok: true, data: verifySignature(args) })
	},
	{
		// Public read, like the page itself: no key is sent and none is
		// required, and it works for any wallet, not only the configured one.
		name: 'get_transparency',
		description:
			"Read a wallet's public transparency page: the balances BuxAPI holds for it, each with a USD value, plus a total, as anyone with the link sees them. Works for any bux_pub_ key whose owner has published the page, and needs no secret key. A 404 means the key is unknown, unpublished or disabled; the endpoint does not say which, on purpose.",
		inputSchema: {
			type: 'object',
			properties: { public_key: str('The bux_pub_... public key of the wallet to look up.') },
			required: ['public_key']
		},
		run: (args) => publicCall('GET', `/v1/public/transparency/${encodeURIComponent(args.public_key)}`)
	},
	{
		name: 'set_transparency',
		description:
			'Publish or unpublish the transparency page of the configured wallet. Off by default. When on, anyone with the link sees the wallet balances and their USD values at transparency_url; the public key alone does not reveal them. Moves no money. Returns the resulting transparency_public flag and the page URL.',
		inputSchema: {
			type: 'object',
			properties: {
				enabled: { type: 'boolean', description: 'true publishes the page, false takes it down.' }
			},
			required: ['enabled']
		},
		run: async (args) => {
			// A boolean is required by the schema, but an assistant that sends
			// "true" as a string should still get what it asked for rather than
			// a 422 from zod.
			const enabled = args.enabled === true || args.enabled === 'true'
			const patched = await call('PATCH', '/v1/wallet', { transparency_public: enabled })
			if (!patched.ok) return patched
			const wallet = await call('GET', '/v1/wallet')
			if (!wallet.ok) return wallet
			return {
				ok: true,
				data: {
					transparency_public: wallet.data?.transparency_public ?? null,
					transparency_url: wallet.data?.transparency_url ?? null
				}
			}
		}
	}
]

// Guarded behind --allow-sends: this is the only tool that moves money, and it
// cannot be undone.
const SEND_TOOL = {
	name: 'send',
	description:
		'Send funds on-chain from the wallet. IRREVERSIBLE and costs a network fee. amount is in the token smallest unit (USDC has 6 decimals, so 1000000 is 1 USDC; btc and ltc are satoshis and litoshis), or the literal "max" to empty the balance. Use get_send_fee first to quote the fee and see what "max" resolves to. Always pass idempotency_key so a retry cannot pay twice.',
	inputSchema: {
		type: 'object',
		properties: {
			chain: { type: 'string', enum: ['base', 'eth', 'polygon', 'bsc', 'solana', 'btc', 'ltc'] },
			token: str('Token symbol, e.g. usdc. On btc and ltc the token is the coin itself (btc, ltc).'),
			to_address: str('Destination address. Checked for validity before broadcast.'),
			amount: str(
				'Integer in the token smallest unit as a string, or the literal "max" to send the full debit balance minus the network fee, resolved at debit time.'
			),
			idempotency_key: str('Your own key. A retry with the same key returns the original send.')
		},
		required: ['chain', 'token', 'to_address', 'amount']
	},
	run: (args) => call('POST', '/v1/send', args)
}

const queryString = (args = {}) => {
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(args)) {
		if (value === undefined || value === null || value === '') continue
		params.set(key, String(value))
	}
	const suffix = params.toString()
	return suffix ? `?${suffix}` : ''
}

/*
 * The same check the docs describe, run locally so a failing integration can
 * be diagnosed rather than guessed at.
 */
const verifySignature = ({ raw_body, signature_header, webhook_secret, tolerance_seconds = 300 }) => {
	const parts = {}
	for (const piece of String(signature_header).split(',')) {
		const [key, value] = piece.split('=', 2).map((s) => (s ?? '').trim())
		if (key && value) parts[key] = value
	}

	if (!parts.t || !parts.v1) {
		return {
			verified: false,
			reason:
				'The header is not in the expected shape. It must be "t=<unix seconds>,v1=<hex>". ' +
				`Parsed keys: ${Object.keys(parts).join(', ') || 'none'}.`
		}
	}

	const expected = createHmac('sha256', webhook_secret)
		.update(`${parts.t}.${raw_body}`)
		.digest('hex')

	const a = Buffer.from(expected, 'hex')
	const b = Buffer.from(parts.v1, 'hex')
	const matches = a.length === b.length && timingSafeEqual(a, b)

	const age = Math.floor(Date.now() / 1000) - Number(parts.t)
	const fresh = Math.abs(age) <= Number(tolerance_seconds)

	if (!matches) {
		return {
			verified: false,
			reason:
				'The HMAC does not match. In order of likelihood: (1) raw_body is not the exact bytes ' +
				'received, because the JSON was parsed and re-serialised somewhere, which changes key ' +
				'order and spacing; (2) the wrong webhook secret; (3) the body was altered by a proxy ' +
				'or by body-parser middleware.',
			expected_v1: expected,
			received_v1: parts.v1,
			signed_value_preview: `${parts.t}.${String(raw_body).slice(0, 80)}${String(raw_body).length > 80 ? '...' : ''}`
		}
	}

	if (!fresh) {
		return {
			verified: false,
			reason: `The signature is valid but the timestamp is ${age} seconds old, outside the ${tolerance_seconds} second window. A real delivery this stale is a replay; while testing, pass a larger tolerance_seconds.`,
			age_seconds: age
		}
	}

	return { verified: true, age_seconds: age }
}

const toolList = () => (ALLOW_SENDS ? [...TOOLS, SEND_TOOL] : TOOLS)

// --- JSON-RPC --------------------------------------------------------------

const send = (message) => {
	process.stdout.write(JSON.stringify(message) + '\n')
}

const result = (id, value) => send({ jsonrpc: '2.0', id, result: value })

const failure = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

const textResult = (id, value, isError = false) =>
	result(id, {
		content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
		isError
	})

const handle = async (message) => {
	const { id, method, params } = message

	// A notification has no id and must never be answered.
	const isNotification = id === undefined || id === null

	switch (method) {
		case 'initialize': {
			const asked = params?.protocolVersion
			const version = SUPPORTED_PROTOCOLS.includes(asked) ? asked : DEFAULT_PROTOCOL
			return result(id, {
				protocolVersion: version,
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: 'buxapi', version: VERSION },
				instructions:
					'Tools for the BuxAPI crypto payment API. Amounts on invoices are USD cents; ' +
					'amounts on sends and deposits are integer strings in the token smallest unit ' +
					'(a send amount may also be the literal "max"). Deposit credits are net of a ' +
					'network fee plus the platform fee (0.5% by default, fee_bps on the wallet). ' +
					(ALLOW_SENDS
						? 'Sends are ENABLED on this server and move real money irreversibly.'
						: 'Sends are disabled. Restart with --allow-sends to enable them.')
			})
		}

		case 'notifications/initialized':
		case 'notifications/cancelled':
			return

		case 'ping':
			return result(id, {})

		case 'tools/list':
			return result(
				id,
				{
					tools: toolList().map(({ name, description, inputSchema }) => ({
						name,
						description,
						inputSchema
					}))
				}
			)

		case 'tools/call': {
			const tool = toolList().find((t) => t.name === params?.name)
			if (!tool) {
				// A refused send should say WHY, not just "unknown tool", or the
				// assistant will keep trying variations of the name.
				if (params?.name === 'send') {
					return textResult(
						id,
						'Sends are disabled on this MCP server. Restart it with --allow-sends if you ' +
							'intend to let an assistant move real funds. This is off by default because ' +
							'a send is irreversible.',
						true
					)
				}
				return failure(id, -32602, `Unknown tool: ${params?.name}`)
			}

			try {
				const outcome = await tool.run(params?.arguments ?? {})
				if (!outcome.ok) return textResult(id, outcome.error, true)
				return textResult(id, outcome.data ?? {})
			} catch (err) {
				warn(`tool ${tool.name} threw:`, err?.message ?? err)
				return textResult(id, `The tool failed: ${err?.message ?? String(err)}`, true)
			}
		}

		// Declared unsupported rather than left to time out.
		case 'resources/list':
			return result(id, { resources: [] })
		case 'prompts/list':
			return result(id, { prompts: [] })

		default:
			if (isNotification) return
			return failure(id, -32601, `Method not found: ${method}`)
	}
}

const main = () => {
	if (!SECRET_KEY) {
		warn('BUXAPI_SECRET_KEY is not set. Tools will report that on first use.')
	}
	warn(`ready. api=${API_BASE} sends=${ALLOW_SENDS ? 'ENABLED' : 'disabled'}`)

	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

	rl.on('line', async (line) => {
		const trimmed = line.trim()
		if (!trimmed) return

		let message
		try {
			message = JSON.parse(trimmed)
		} catch {
			warn('ignoring unparseable line')
			return
		}

		try {
			await handle(message)
		} catch (err) {
			warn('handler threw:', err?.message ?? err)
			if (message?.id !== undefined && message?.id !== null) {
				failure(message.id, -32603, 'Internal error')
			}
		}
	})

	rl.on('close', () => process.exit(0))
}

main()
