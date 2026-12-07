import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ProtectState } from './protect/types.ts'

export interface HealthReport {
  status: 'ok' | 'degraded'
  protect: { state: ProtectState; cooldownSeconds: number }
  hap: { paired: boolean; port: number }
  accessories: number
  /** Accessories currently showing "No Response" in Home (Protect down, or the device itself offline). */
  accessoriesNotResponding: number
  activeStreams: number
}

export interface HealthServer {
  /** Resolves with the bound port (pass 0 for an ephemeral one). */
  listen(port: number, host?: string): Promise<number>
  close(): Promise<void>
}

/**
 * `GET /health`. Always 200 so Docker/curl checks see the service as alive even while the UDM is down;
 * the body's `status` and `protect.state` carry the detail.
 */
export function createHealthServer(report: () => HealthReport): HealthServer {
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    if (path !== '/health') {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    const body = JSON.stringify(report())
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(req.method === 'HEAD' ? undefined : body)
  })

  return {
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve((server.address() as AddressInfo).port)
        })
      })
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
