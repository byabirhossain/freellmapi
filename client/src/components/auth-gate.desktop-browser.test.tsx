// @vitest-environment jsdom
//
// #1399: the desktop app's dashboard opened in a normal browser tab has no
// preload bridge, and the gate never fetches a session on its own: there is
// no hidden machine account and no session without a password. A browser tab
// always shows the Sign In form, on a desktop install as well as on web and
// Docker installs. The fetch stub counts calls to /api/auth/desktop-session
// and the tests assert the gate never makes one.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { AuthGate } from './auth-gate'


let root: Root
let container: HTMLDivElement
let sessionCalls: number

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <AuthGate><div data-testid="app">dashboard</div></AuthGate>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  sessionCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/api/auth/desktop-session')) {
      sessionCalls++
      return json({ error: { message: 'forbidden' } }, 403)
    }
    if (url.endsWith('/api/auth/status')) {
      return json({ needsSetup: false, authenticated: false, email: null })
    }
    return json({ error: { message: `unexpected ${url}` } }, 404)
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('AuthGate in a browser tab (#1399)', () => {
  it('on a desktop install shows the Sign In form and never fetches a session', async () => {
    mount()
    await flush()
    expect(sessionCalls).toBe(0)
    expect(container.querySelector('[data-testid="app"]')).toBeNull()
    expect(container.querySelector('input[type="password"]')).not.toBeNull()
  })

  it('on a web or Docker install shows the Sign In form and never fetches a session', async () => {
    mount()
    await flush()
    expect(sessionCalls).toBe(0)
    expect(container.querySelector('[data-testid="app"]')).toBeNull()
    expect(container.querySelector('input[type="password"]')).not.toBeNull()
  })
})
  