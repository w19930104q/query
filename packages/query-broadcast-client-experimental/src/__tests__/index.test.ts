import { QueryClient } from '@tanstack/query-core'
import { createKey, sleep } from '@tanstack/query-test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { broadcastQueryClient } from '..'
import type { QueryCache } from '@tanstack/query-core'
import type { BroadcastChannel } from 'broadcast-channel'
import type { BroadcastErrorEvent } from '..'

const mockPostMessage = vi
  .fn<BroadcastChannel['postMessage']>()
  .mockResolvedValue(undefined)
const mockClose = vi.fn<BroadcastChannel['close']>()
let lastCreatedChannel: { onmessage: ((action: any) => void) | null }

vi.mock(import('broadcast-channel'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    BroadcastChannel: class MockBroadcastChannel {
      readonly id = 0
      readonly name: string
      readonly options = {}
      readonly type = 'simulate'
      readonly isClosed = false
      onmessage = null
      postMessage = mockPostMessage
      close = mockClose
      addEventListener = vi.fn<BroadcastChannel['addEventListener']>()
      removeEventListener = vi.fn<BroadcastChannel['removeEventListener']>()
      constructor(name: string) {
        this.name = name
        lastCreatedChannel = this
      }
    },
  }
})

describe('broadcastQueryClient', () => {
  let queryClient: QueryClient
  let queryCache: QueryCache

  beforeEach(() => {
    queryClient = new QueryClient()
    queryCache = queryClient.getQueryCache()
    mockPostMessage.mockResolvedValue(undefined)
    mockPostMessage.mockClear()
    mockClose.mockReset()
  })

  it('should subscribe to the query cache', () => {
    broadcastQueryClient({
      queryClient,
      broadcastChannel: 'test_channel',
    })
    expect(queryCache.hasListeners()).toBe(true)
  })

  it('should not have any listeners after cleanup', () => {
    const unsubscribe = broadcastQueryClient({
      queryClient,
      broadcastChannel: 'test_channel',
    })
    unsubscribe()
    expect(queryCache.hasListeners()).toBe(false)
  })

  describe('incoming message handling', () => {
    it('should keep broadcasting local changes after applying an incoming message throws', () => {
      const remoteKey = createKey()
      const localKey = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // Simulate some other part of the app (e.g. another cache subscriber)
      // throwing synchronously while an incoming cross-tab message is being
      // applied locally.
      const explodingUnsubscribe = queryCache.subscribe(() => {
        throw new Error('boom from an unrelated cache listener')
      })

      expect(() => {
        lastCreatedChannel.onmessage?.({
          type: 'added',
          queryHash: JSON.stringify(remoteKey),
          queryKey: remoteKey,
          state: { data: 1 },
        })
      }).toThrow('boom')

      explodingUnsubscribe()
      mockPostMessage.mockClear()

      // A later local change must still be broadcast to other tabs, instead
      // of being silently swallowed because the transaction flag got stuck.
      queryClient.setQueryData(localKey, { value: 1 })
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: localKey }),
      )
    })

    it('should keep broadcasting local changes after query.setState throws for an existing query', () => {
      const existingKey = createKey()
      const localKey = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // Populate the cache with an existing query so the incoming message
      // below is applied via `query.setState` rather than `queryCache.build`.
      queryClient.setQueryData(existingKey, { value: 0 })
      const existingQuery = queryCache.find({ queryKey: existingKey })!

      const explodingUnsubscribe = queryCache.subscribe(() => {
        throw new Error('boom from an unrelated cache listener')
      })

      // Use version 99 so it passes the local version check (local is at ~1).
      expect(() => {
        lastCreatedChannel.onmessage?.({
          type: 'updated',
          queryHash: existingQuery.queryHash,
          queryKey: existingKey,
          state: { data: 2 },
          instanceId: 77,
          version: 99,
        })
      }).toThrow('boom')

      explodingUnsubscribe()
      mockPostMessage.mockClear()

      queryClient.setQueryData(localKey, { value: 1 })
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: localKey }),
      )
    })

    it('should not overwrite an existing query with data when an "added" message arrives for it', () => {
      const existingKey = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // A query that already resolved in this tab (e.g. it fetched before
      // another tab mounted the same key).
      queryClient.setQueryData(existingKey, { value: 'resolved' })
      const existingQuery = queryCache.find({ queryKey: existingKey })!

      // Another tab just mounted the same key for the first time, so its
      // `build()` broadcasts an `added` message with a pending state and
      // no data.
      lastCreatedChannel.onmessage?.({
        type: 'added',
        queryHash: existingQuery.queryHash,
        queryKey: existingKey,
        state: { status: 'pending', data: undefined },
      })
      expect(queryClient.getQueryData(existingKey)).toStrictEqual({
        value: 'resolved',
      })
      expect(queryClient.getQueryState(existingKey)?.status).toBe('success')
    })

    it('should adopt an "added" message\'s state for an existing query that has no data yet', () => {
      const existingKey = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // This tab has already built the query (e.g. an observer mounted it)
      // but hasn't fetched it yet.
      const existingQuery = queryCache.build(queryClient, {
        queryKey: existingKey,
      })

      // Another tab already had this key resolved (e.g. via `initialData`)
      // when it mounted, so its `added` message carries real data.
      lastCreatedChannel.onmessage?.({
        type: 'added',
        queryHash: existingQuery.queryHash,
        queryKey: existingKey,
        state: { status: 'success', data: { value: 'from other tab' } },
      })
      expect(queryClient.getQueryData(existingKey)).toStrictEqual({
        value: 'from other tab',
      })
    })
  })

  describe('echo suppression', () => {
    it('should ignore updated messages from its own instanceId', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // Perform a local update to establish a known state.
      queryClient.setQueryData(key, 'local')
      const query = queryCache.find({ queryKey: key })!

      // Extract the instanceId from the outgoing updated postMessage call.
      const updatedCall = mockPostMessage.mock.calls.find(
        (call) =>
          (call[0] as any).type === 'updated' &&
          (call[0] as any).queryHash === query.queryHash,
      )
      expect(updatedCall).toBeDefined()
      const ownInstanceId = (updatedCall![0] as any).instanceId
      expect(typeof ownInstanceId).toBe('number')

      mockPostMessage.mockClear()

      // Simulate receiving our own echo — should be silently ignored.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'stale-echo' },
        instanceId: ownInstanceId,
        version: 1,
      })

      // The local data must remain unchanged (echo was ignored).
      expect(queryClient.getQueryData(key)).toBe('local')
    })

    it('should not suppress messages from a different instanceId', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, 'local')
      const query = queryCache.find({ queryKey: key })!

      // Use an instanceId that is clearly not ours.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'from-other-tab' },
        instanceId: 99999,
        version: 10,
      })

      expect(queryClient.getQueryData(key)).toBe('from-other-tab')
    })
  })

  describe('version arbitration', () => {
    it('should only apply an updated message when its version is newer', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, 'v1')
      const query = queryCache.find({ queryKey: key })!

      // Simulate receiving v2 from another tab.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'v2' },
        instanceId: 42,
        version: 2,
      })
      expect(queryClient.getQueryData(key)).toBe('v2')

      // Simulate receiving an older version (v1) — must be ignored.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'stale-v1' },
        instanceId: 42,
        version: 1,
      })
      expect(queryClient.getQueryData(key)).toBe('v2')

      // Simulate receiving the same version — must be ignored.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'duplicate-v2' },
        instanceId: 42,
        version: 2,
      })
      expect(queryClient.getQueryData(key)).toBe('v2')
    })

    it('should apply messages without a version for backward compatibility', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      // Establish a local version by making a local update.
      queryClient.setQueryData(key, 'local-v1')
      const query = queryCache.find({ queryKey: key })!

      // Simulate a message from an older client that doesn't include
      // instanceId or version — should still be applied.
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'from-old-client' },
      })
      expect(queryClient.getQueryData(key)).toBe('from-old-client')
    })

    it('should converge to the latest version across two separate query clients', () => {
      const key = createKey()

      // Simulate Tab A: set up its broadcast client and make a local update.
      const clientA = new QueryClient()
      const postCallsA: Array<any> = []
      const postA = vi.fn<BroadcastChannel['postMessage']>().mockImplementation((msg: any) => {
        postCallsA.push(msg)
        return Promise.resolve()
      })
      const closeA = vi.fn<BroadcastChannel['close']>()
      let channelAOnmessage: ((action: any) => void) | null = null

      // Override lastCreatedChannel capture for Tab A.
      const origMockPostMessage = mockPostMessage
      // Swap mockPostMessage to postA for Tab A's construction.
      vi.mocked(mockPostMessage).mockImplementation(postA.getMockImplementation()!)
      broadcastQueryClient({
        queryClient: clientA,
        broadcastChannel: 'convergence_test',
      })
      channelAOnmessage = lastCreatedChannel.onmessage

      // Tab A sets data.
      clientA.setQueryData(key, 'a1')

      // Now simulate Tab B with its own postMessage capture.
      const postCallsB: Array<any> = []
      const postB = vi.fn<BroadcastChannel['postMessage']>().mockImplementation((msg: any) => {
        postCallsB.push(msg)
        return Promise.resolve()
      })
      vi.mocked(mockPostMessage).mockImplementation(postB.getMockImplementation()!)

      const clientB = new QueryClient()
      broadcastQueryClient({
        queryClient: clientB,
        broadcastChannel: 'convergence_test',
      })
      const channelBOnmessage = lastCreatedChannel.onmessage

      // Deliver Tab A's message to Tab B.
      const aMsg = postCallsA.find((m) => m.type === 'updated' && m.queryKey === key)
      expect(aMsg).toBeDefined()
      channelBOnmessage?.(aMsg)
      expect(clientB.getQueryData(key)).toBe('a1')

      // Tab B makes its own update (must have a higher version than Tab A's).
      clientB.setQueryData(key, 'b1')
      const bMsg = postCallsB.find((m) => m.type === 'updated' && m.queryKey === key)
      expect(bMsg).toBeDefined()
      expect(bMsg.version).toBeGreaterThan(aMsg.version)

      // Deliver Tab B's message back to Tab A.
      channelAOnmessage?.(bMsg)
      expect(clientA.getQueryData(key)).toBe('b1')

      // Both have converged.
      expect(clientA.getQueryData(key)).toBe('b1')
      expect(clientB.getQueryData(key)).toBe('b1')
    })
  })

  describe('version tracking on outgoing broadcasts', () => {
    it('should include instanceId and version in updated messages', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, 'value')

      const postCall = mockPostMessage.mock.calls.find(
        (call) =>
          (call[0] as any).type === 'updated' &&
          (call[0] as any).queryKey === key,
      )
      expect(postCall).toBeDefined()
      const msg = postCall![0] as any
      expect(typeof msg.instanceId).toBe('number')
      expect(typeof msg.version).toBe('number')
      expect(msg.version).toBeGreaterThan(0)
    })

    it('should increment version on each local update of the same query', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, 'first')
      queryClient.setQueryData(key, 'second')

      const postCalls = mockPostMessage.mock.calls
        .filter(
          (call) =>
            (call[0] as any).type === 'updated' &&
            (call[0] as any).queryKey === key,
        )
        .map((call) => (call[0] as any).version)

      expect(postCalls).toHaveLength(2)
      expect(postCalls[0]).toBe(1)
      expect(postCalls[1]).toBe(2)
    })

    it('should clear version tracking when a query is removed so a fresh update is accepted', () => {
      const key = createKey()

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, 'initial')
      const query = queryCache.find({ queryKey: key })!

      // Confirm an updated broadcast was sent.
      const postCall = mockPostMessage.mock.calls.find(
        (call) =>
          (call[0] as any).type === 'updated' &&
          (call[0] as any).queryKey === key,
      )
      expect(postCall).toBeDefined()

      // Simulate receiving a removal broadcast — version tracking is cleared.
      lastCreatedChannel.onmessage?.({
        type: 'removed',
        queryHash: query.queryHash,
        queryKey: key,
      })

      // Re-populate the query locally.
      mockPostMessage.mockClear()
      queryClient.setQueryData(key, 'after-removal')

      // Another tab sends an update with version 2, which is higher than
      // our freshly-reset local counter (which started over at 1).
      lastCreatedChannel.onmessage?.({
        type: 'updated',
        queryHash: query.queryHash,
        queryKey: key,
        state: { data: 'from-other-tab' },
        instanceId: 77,
        version: 2,
      })
      expect(queryClient.getQueryData(key)).toBe('from-other-tab')
    })
  })

  describe('postMessage error handling', () => {
    let originalEnv: string | undefined

    beforeEach(() => {
      originalEnv = process.env['NODE_ENV']
    })

    afterEach(() => {
      process.env['NODE_ENV'] = originalEnv
    })

    it('should not cause an unhandled rejection when onBroadcastError itself throws', async () => {
      const key = createKey()
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const unhandledRejections: Array<unknown> = []
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason)
      }
      process.on('unhandledRejection', onUnhandledRejection)

      try {
        const onBroadcastError = vi.fn<() => never>().mockImplementation(() => {
          throw new Error('boom')
        })

        broadcastQueryClient({
          queryClient,
          broadcastChannel: 'test_channel',
          onBroadcastError,
        })

        queryClient.setQueryData(key, { value: 1 })
        await sleep(0)
        expect(onBroadcastError).toHaveBeenCalledWith(
          cloneError,
          expect.objectContaining<BroadcastErrorEvent>({
            type: 'added',
            queryHash: expect.any(String) as string,
            queryKey: key,
          }),
        )
        expect(unhandledRejections).toHaveLength(0)
      } finally {
        process.off('unhandledRejection', onUnhandledRejection)
      }
    })

    it('should warn in dev when onBroadcastError itself throws', async () => {
      const key = createKey()
      process.env['NODE_ENV'] = 'development'
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      const callbackError = new Error('boom')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const consoleWarnMock = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
        onBroadcastError: () => {
          throw callbackError
        },
      })

      queryClient.setQueryData(key, { value: 1 })
      await sleep(0)
      expect(consoleWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('onBroadcastError threw while handling'),
        callbackError,
      )
    })

    it('should not cause an unhandled rejection when async onBroadcastError rejects', async () => {
      const key = createKey()
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const unhandledRejections: Array<unknown> = []
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason)
      }
      process.on('unhandledRejection', onUnhandledRejection)

      try {
        const onBroadcastError = vi
          .fn<() => Promise<never>>()
          .mockRejectedValueOnce(new Error('async boom'))

        broadcastQueryClient({
          queryClient,
          broadcastChannel: 'test_channel',
          onBroadcastError,
        })

        queryClient.setQueryData(key, { value: 1 })
        await sleep(10)
        expect(onBroadcastError).toHaveBeenCalledWith(
          cloneError,
          expect.objectContaining<BroadcastErrorEvent>({
            type: 'added',
            queryHash: expect.any(String) as string,
            queryKey: key,
          }),
        )
        expect(unhandledRejections).toHaveLength(0)
      } finally {
        process.off('unhandledRejection', onUnhandledRejection)
      }
    })

    it('should warn in dev when async onBroadcastError rejects', async () => {
      const key = createKey()
      process.env['NODE_ENV'] = 'development'
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      const asyncError = new Error('async boom')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const consoleWarnMock = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
        onBroadcastError: () => Promise.reject(asyncError),
      })

      queryClient.setQueryData(key, { value: 1 })
      await sleep(10)
      expect(consoleWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('onBroadcastError threw while handling'),
        asyncError,
      )
    })

    it('should call onBroadcastError when postMessage fails', async () => {
      const key = createKey()
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const onBroadcastError =
        vi.fn<
          (error: unknown, event: BroadcastErrorEvent) => void | Promise<void>
        >()
      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
        onBroadcastError,
      })

      queryClient.setQueryData(key, { value: 1 })
      await sleep(0)
      expect(onBroadcastError).toHaveBeenCalledWith(
        cloneError,
        expect.objectContaining<BroadcastErrorEvent>({
          type: 'added',
          queryHash: expect.any(String) as string,
          queryKey: key,
        }),
      )
    })

    it('should warn in dev when postMessage fails and onBroadcastError is not provided', async () => {
      const key = createKey()
      process.env['NODE_ENV'] = 'development'
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const consoleWarnMock = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, { value: 1 })
      await sleep(0)
      expect(consoleWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('cross-tab sync for this query was skipped'),
        cloneError,
      )
    })

    it('should not warn in production when postMessage fails', async () => {
      const key = createKey()
      process.env['NODE_ENV'] = 'production'
      const cloneError = new DOMException('DataCloneError', 'DataCloneError')
      mockPostMessage.mockRejectedValueOnce(cloneError)

      const consoleWarnMock = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {})

      broadcastQueryClient({
        queryClient,
        broadcastChannel: 'test_channel',
      })

      queryClient.setQueryData(key, { value: 1 })
      await sleep(0)
      expect(consoleWarnMock).not.toHaveBeenCalled()
    })
  })
})
