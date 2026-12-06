import { Agent } from 'undici'
import type { Dispatcher } from 'undici'
import { LoginRefusedError } from './login-gate.ts'
import type { LoginGate, LoginTicket } from './login-gate.ts'

/*
 * The one choke point for UniFi OS logins. `unifi-protect` logs in on connect AND re-logs in on any 401 from inside
 * the library (see the finding in login-gate.ts); both are `POST /api/auth/login` on the dispatcher we inject.
 * This interceptor asks the LoginGate before that request leaves, and settles the gate from what comes back.
 */

const LOGIN_PATH = '/api/auth/login'

// Errors raised before any byte reached a server application: the controller never judged the credentials.
const NEVER_REACHED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'])

type Handler = Dispatcher.DispatchHandler

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | undefined
  return e?.code ?? e?.cause?.code
}

function settlingHandler(inner: Handler, ticket: LoginTicket): Handler {
  let sawResponse = false
  return {
    onRequestStart: (...a) => inner.onRequestStart?.(...a),
    onRequestUpgrade: (...a) => inner.onRequestUpgrade?.(...a),
    onResponseStart: (controller, statusCode, headers, statusMessage) => {
      if (statusCode >= 200) {
        sawResponse = true
        if (statusCode < 300) ticket.succeed()
        else ticket.fail()
      }
      return inner.onResponseStart?.(controller, statusCode, headers, statusMessage)
    },
    onResponseData: (...a) => inner.onResponseData?.(...a),
    onResponseEnd: (...a) => inner.onResponseEnd?.(...a),
    onResponseError: (controller, err) => {
      if (!sawResponse) {
        const code = errorCode(err)
        if (code !== undefined && NEVER_REACHED.has(code)) ticket.abandon()
        else ticket.fail()
      }
      return inner.onResponseError?.(controller, err)
    },
  }
}

export function loginGateInterceptor(gate: LoginGate): Dispatcher.DispatcherComposeInterceptor {
  return (dispatch) => (opts, handler) => {
    const isLogin = opts.method === 'POST' && typeof opts.path === 'string' && opts.path.split('?')[0] === LOGIN_PATH
    if (!isLogin) return dispatch(opts, handler)

    let ticket: LoginTicket
    try {
      ticket = gate.begin()
    } catch (err) {
      if (err instanceof LoginRefusedError) {
        handler.onResponseError?.(null as never, err)
        return true
      }
      throw err
    }
    return dispatch(opts, settlingHandler(handler, ticket))
  }
}

/**
 * The dispatcher handed to `ProtectClient.connect`. UniFi OS presents a self-signed certificate on the LAN, so the
 * caller passes `{ rejectUnauthorized: false }` unless PROTECT_VERIFY_TLS=true (same trade the agent makes today).
 */
export function createGatedAgent(gate: LoginGate, connect: Record<string, unknown> = {}): Dispatcher {
  // connections: 1 serialises every request the library makes on its own (bootstrap refresh, relogin): the UDM
  // becomes unresponsive under parallel API calls (B8).
  return new Agent({ connect, connections: 1 }).compose(loginGateInterceptor(gate))
}
