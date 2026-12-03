// Drives the MCP server over its real stdio transport.
//
//     node mcp/test.js
//
// The protocol is hand-written here rather than taken from the SDK, so it gets
// exercised for real: a spawned process, newline-delimited JSON-RPC in and out,
// and the handshake in the order a client actually performs it.
//
// Everything asserted below is protocol shape, the local signature tool, or a
// connection to a loopback port nothing listens on, so the suite reaches no
// network and needs no key.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

const startServer = (args = [], envOverrides = {}) => {
	const child = spawn(process.execPath, [join(here, 'index.js'), ...args], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, BUXAPI_SECRET_KEY: 'bux_sec_test_key_not_used_for_local_tools', ...envOverrides }
	})

	const pending = new Map()
	let buffer = ''

	child.stdout.on('data', (chunk) => {
		buffer += chunk.toString()
		let index
		while ((index = buffer.indexOf('\n')) !== -1) {
			const line = buffer.slice(0, index).trim()
			buffer = buffer.slice(index + 1)
			if (!line) continue

			let message
			try {
				message = JSON.parse(line)
			} catch {
				throw new Error(`server wrote a non-JSON line to stdout: ${line.slice(0, 120)}`)
			}

			const resolve = pending.get(message.id)
			if (resolve) {
				pending.delete(message.id)
				resolve(message)
			}
		}
	})

	let nextId = 1

	const request = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++
			pending.set(id, resolve)
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
			setTimeout(() => {
				if (pending.has(id)) {
					pending.delete(id)
					reject(new Error(`timed out waiting for ${method}`))
				}
			}, 10_000)
		})

	const notify = (method, params) => {
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
	}

	return { child, request, notify, stop: () => child.kill() }
}

let passed = 0
const check = async (name, fn) => {
	await fn()
	passed += 1
	console.log(`  ok  ${name}`)
}

const parseToolText = (response) => {
	assert.ok(response.result, 'no result on the response')
	const text = response.result.content?.[0]?.text
	assert.ok(typeof text === 'string', 'tool returned no text content')
	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

const run = async () => {
	console.log('\nmcp protocol')
	const server = startServer()

	try {
		let toolNames = []
		let listed = []

		await check('initialize returns a protocol version and server info', async () => {
			const response = await server.request('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' }
			})
			assert.equal(response.jsonrpc, '2.0')
			// The client asked for a version we support, so it must be echoed
			// back rather than replaced with our newest.
			assert.equal(response.result.protocolVersion, '2024-11-05')
			assert.equal(response.result.serverInfo.name, 'buxapi')
			assert.ok(response.result.capabilities.tools, 'tools capability missing')
		})

		await check('a notification is not answered', async () => {
			// If the server replied to this, the id-less message would have to
			// come back somehow; the assertion is that the next request still
			// pairs correctly with its own id.
			server.notify('notifications/initialized')
			const response = await server.request('ping')
			assert.deepEqual(response.result, {})
		})

		await check('tools/list returns tools with valid JSON Schema', async () => {
			const response = await server.request('tools/list')
			const tools = response.result.tools
			assert.ok(Array.isArray(tools) && tools.length > 0)

			for (const tool of tools) {
				assert.ok(tool.name, 'a tool has no name')
				assert.ok(tool.description, `${tool.name} has no description`)
				assert.equal(tool.inputSchema.type, 'object', `${tool.name} schema is not an object`)
				for (const required of tool.inputSchema.required ?? []) {
					assert.ok(
						tool.inputSchema.properties?.[required],
						`${tool.name} requires "${required}" but does not define it`
					)
				}
			}

			toolNames = tools.map((t) => t.name)
			listed = tools
		})

		await check('send is absent unless --allow-sends is passed', () => {
			assert.ok(!toolNames.includes('send'), 'send was exposed without the flag')
			assert.ok(toolNames.includes('create_invoice'), 'create_invoice is missing')
			assert.ok(toolNames.includes('verify_webhook_signature'), 'verify tool is missing')
		})

		await check('the transparency tools are listed and require what the contract names', () => {
			const get = listed.find((t) => t.name === 'get_transparency')
			const set = listed.find((t) => t.name === 'set_transparency')
			assert.ok(get, 'get_transparency is missing')
			assert.ok(set, 'set_transparency is missing')
			assert.ok(get.inputSchema.required.includes('public_key'), 'get_transparency should require public_key')
			assert.equal(get.inputSchema.properties.public_key.type, 'string')
			assert.ok(set.inputSchema.required.includes('enabled'), 'set_transparency should require enabled')
			assert.equal(set.inputSchema.properties.enabled.type, 'boolean')
		})

		await check('the address tools offer the utxo family', () => {
			// Bitcoin and Litecoin share one allocation (family utxo). A schema
			// that stops at evm|solana would have the assistant tell a merchant
			// the API cannot hand out a BTC address.
			for (const name of ['create_address', 'list_addresses']) {
				const tool = listed.find((t) => t.name === name)
				assert.ok(tool, `${name} is missing`)
				assert.deepEqual(tool.inputSchema.properties.family.enum, ['evm', 'solana', 'utxo'])
			}
		})

		await check('get_send_fee accepts the utxo chains', () => {
			const tool = listed.find((t) => t.name === 'get_send_fee')
			for (const chain of ['btc', 'ltc']) {
				assert.ok(tool.inputSchema.properties.chain.enum.includes(chain), `get_send_fee should accept ${chain}`)
			}
		})

		await check('calling send without the flag explains why, as an error result', async () => {
			const response = await server.request('tools/call', { name: 'send', arguments: {} })
			assert.equal(response.result.isError, true)
			assert.match(response.result.content[0].text, /--allow-sends/)
		})

		await check('an unknown tool is a JSON-RPC error', async () => {
			const response = await server.request('tools/call', { name: 'nope', arguments: {} })
			assert.ok(response.error, 'expected a protocol-level error')
			assert.equal(response.error.code, -32602)
		})

		// --- the local signature tool, against known-good values -------------

		const secret = 'whsec_test_secret'
		// Deliberately carries whitespace, so JSON.parse then JSON.stringify
		// produces DIFFERENT bytes. A compact body would round-trip identically
		// and the re-serialisation test below would prove nothing.
		const body = '{"id": "inv_abc", "status": "paid", "amount": "2500"}'
		const now = Math.floor(Date.now() / 1000)
		const goodHmac = createHmac('sha256', secret).update(`${now}.${body}`).digest('hex')

		await check('a correct signature verifies', async () => {
			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: {
					raw_body: body,
					signature_header: `t=${now},v1=${goodHmac}`,
					webhook_secret: secret
				}
			})
			const out = parseToolText(response)
			assert.equal(out.verified, true, `expected verified, got: ${JSON.stringify(out)}`)
		})

		await check('a re-serialised body fails, and the reason names that cause', async () => {
			// The exact mistake this tool exists to diagnose: same JSON, parsed
			// and re-encoded, so the bytes differ and the HMAC cannot match.
			const reserialised = JSON.stringify(JSON.parse(body))
			assert.notEqual(reserialised, body, 'test setup: bodies must differ')

			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: {
					raw_body: reserialised,
					signature_header: `t=${now},v1=${goodHmac}`,
					webhook_secret: secret
				}
			})
			const out = parseToolText(response)
			assert.equal(out.verified, false)
			assert.match(out.reason, /re-serialised|raw/i)
			assert.ok(out.expected_v1 && out.received_v1, 'both signatures should be reported')
		})

		await check('the wrong secret fails', async () => {
			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: {
					raw_body: body,
					signature_header: `t=${now},v1=${goodHmac}`,
					webhook_secret: 'whsec_wrong'
				}
			})
			assert.equal(parseToolText(response).verified, false)
		})

		await check('a stale timestamp fails even with a valid hmac', async () => {
			const old = now - 4000
			const oldHmac = createHmac('sha256', secret).update(`${old}.${body}`).digest('hex')
			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: {
					raw_body: body,
					signature_header: `t=${old},v1=${oldHmac}`,
					webhook_secret: secret
				}
			})
			const out = parseToolText(response)
			assert.equal(out.verified, false)
			assert.match(out.reason, /window|replay|old/i)
		})

		await check('a malformed header is reported as malformed, not as a mismatch', async () => {
			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: { raw_body: body, signature_header: 'garbage', webhook_secret: secret }
			})
			const out = parseToolText(response)
			assert.equal(out.verified, false)
			assert.match(out.reason, /shape|expected/i)
		})

		await check('a signature of the wrong length does not crash the comparison', async () => {
			// timingSafeEqual throws on unequal lengths, so this must be caught
			// by the length check before it gets there.
			const response = await server.request('tools/call', {
				name: 'verify_webhook_signature',
				arguments: { raw_body: body, signature_header: `t=${now},v1=abcd`, webhook_secret: secret }
			})
			assert.equal(parseToolText(response).verified, false)
		})
	} finally {
		server.stop()
	}

	// --- a second server, with sends enabled ---------------------------------

	console.log('\nmcp with --allow-sends')
	const sendServer = startServer(['--allow-sends'])
	try {
		await sendServer.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} })

		await check('send is exposed when the flag is passed', async () => {
			const response = await sendServer.request('tools/list')
			const names = response.result.tools.map((t) => t.name)
			assert.ok(names.includes('send'), 'send should be exposed with --allow-sends')
		})

		await check('the send schema requires the fields that prevent a mistake', async () => {
			const response = await sendServer.request('tools/list')
			const send = response.result.tools.find((t) => t.name === 'send')
			for (const field of ['chain', 'token', 'to_address', 'amount']) {
				assert.ok(send.inputSchema.required.includes(field), `send should require ${field}`)
			}
			assert.match(send.description, /IRREVERSIBLE/)
			for (const chain of ['btc', 'ltc']) {
				assert.ok(send.inputSchema.properties.chain.enum.includes(chain), `send should accept ${chain}`)
			}
		})
	} finally {
		sendServer.stop()
	}

	// --- a third server, with no key at all ----------------------------------
	//
	// The base URL points at a loopback port nothing listens on, so a tool that
	// really tries the network fails with a refused connection at once, while a
	// tool that insists on the key fails before any socket is opened. The two
	// error texts tell the paths apart without a network or a real key.

	console.log('\nmcp without a key')
	const keyless = startServer([], { BUXAPI_SECRET_KEY: '', BUXAPI_BASE_URL: 'http://127.0.0.1:9' })
	try {
		await keyless.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} })

		await check('get_transparency needs no key: it goes straight to the network', async () => {
			const response = await keyless.request('tools/call', {
				name: 'get_transparency',
				arguments: { public_key: 'bux_pub_7Yd4Qk9v2mTb8sXaLpR3ZnHc6JwEuFgKmQ2Ts9VbXe1Z' }
			})
			assert.equal(response.result.isError, true)
			const text = response.result.content[0].text
			assert.doesNotMatch(text, /BUXAPI_SECRET_KEY/, 'the public read demanded a key')
			assert.match(text, /Could not reach/)
		})

		await check('a bearer tool without the key says so before touching the network', async () => {
			const response = await keyless.request('tools/call', { name: 'set_transparency', arguments: { enabled: true } })
			assert.equal(response.result.isError, true)
			assert.match(response.result.content[0].text, /BUXAPI_SECRET_KEY is not set/)
		})
	} finally {
		keyless.stop()
	}

	console.log(`\n${passed} checks passed`)
}

run().catch((err) => {
	console.error('\nFAILED:', err.message)
	process.exitCode = 1
})
